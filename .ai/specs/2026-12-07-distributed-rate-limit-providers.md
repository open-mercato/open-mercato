# Distributed rate-limit providers

Extends: .ai/specs/implemented/SPEC-030-2026-02-09-rate-limiting.md

## 📝 TLDR

Mercato deployments can opt into a separately installed npm provider for shared rate-limit state. The first alternate backend uses PostgreSQL, giving operators a shared option without a Redis limiter. Endpoint policies, HTTP responses, and the existing memory and Redis configurations keep their behavior.

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| Which alternate store? | Dedicated PostgreSQL pool and operator-provisioned counter table | Tests a Redis-free limiter against infrastructure Mercato deployments already use. The operator controls the rate-limit database and its resource budget. |
| Which limiter semantics? | The existing weighted consume, read, reset, penalty, reward and explicit block operations | Auth, cart and other consumers keep one stable facade and their policy. |
| How can operators switch? | Coordinated deployment with a known new counter window | Independent stores cannot share a live budget without dual writes or state transfer. Preserve a safe cutover with a quiesced traffic window. |
| Does this need a settings screen? | No. Use deployment configuration and existing readiness and telemetry channels. | Selection and key lifecycle affect the entire deployment. |

## 📝 Overview

The shared `RateLimiterService` exposes the same contract through the DI service and the core process singleton. The catch-all API dispatcher applies route-metadata limits. Auth and cart also use scoped handler-level keys and explicit policy. Requests may receive 429 on a denied decision or a policy-specific response when enforcement is degraded. The proposal keeps those branches in the host and makes the counter backend replaceable.

## 📝 Problem Statement

The current limiter constructs memory or Redis instances internally. Its `sharedEnabled` flag is tied to the Redis configuration, and the deployment-level cache and queue providers have no effect on rate-limit counters. The existing Redis implementation insures eligible limits with in-memory counts. Required-shared limits receive a degraded result when Redis is missing or fails, which lets a caller refuse the operation. [Rate limiter service](../../packages/shared/src/lib/ratelimit/service.ts) · [HTTP helper](../../packages/shared/src/lib/ratelimit/helpers.ts) · [Cart policy](../../packages/core/src/modules/cart/lib/promotionRateLimit.ts)

The original rate-limiting spec describes the initial memory/Redis release and deliberately excludes database stores. The optional PostgreSQL implementation proposed here targets deployments explicitly seeking an alternative. The process-local API-key bcrypt admission control is a separate protection and keeps its existing behavior. [Rate limiting spec](implemented/SPEC-030-2026-02-09-rate-limiting.md) · [API-key admission control](2026-11-06-api-key-bcrypt12-rate-limiting.md)

## 📝 Proposed Solution

Use the current service as the policy facade. Packages implement atomic counter operations, bounded readiness and resource cleanup. Qualify an explicitly installed PostgreSQL adapter after compatibility tests freeze the existing stock behavior. Existing strategy selections continue through their built-ins.

Redis documents why counter increments and expiration must be combined atomically, and PostgreSQL guarantees an atomic insert-or-update outcome with `ON CONFLICT DO UPDATE`. The latter is a reasonable primitive for one key per decision if expiration, block calculation and the returned result are part of the same serialized operation. A generic cache cannot guarantee those semantics, and gateway protection cannot see all app-specific compound keys or successful-login resets. [Redis INCR and rate limiter pattern](https://redis.io/docs/latest/commands/incr/) · [PostgreSQL INSERT](https://www.postgresql.org/docs/18/sql-insert.html)

## 📝 Delta

### Capability: distributed-rate-limit-providers

#### ADDED Requirement: Explicit shared-store selection

Mercato SHALL support an app-registered shared counter backend while preserving the existing strategy when no provider is selected.

##### Scenario: Two web replicas consume a common budget

- WHEN both replicas use the same installed provider and deployment namespace and the same logical limit
- THEN attempts are counted against one shared budget, and quota rejection preserves the endpoint's 429 and rate-limit headers.

##### Scenario: Provider is invalid at startup

- WHEN an operator explicitly selects an unavailable, incompatible or missing store
- THEN provider initialization reports a sanitized selection error and the enforcement process fails readiness without starting with a local-only budget.

#### ADDED Requirement: Endpoint-owned degradation behavior

The selected store SHALL report an unavailable operation separately from an exhausted quota, and the host SHALL respect the caller's existing shared and fail-closed settings.

##### Scenario: A required-shared mutation sees a store outage

- WHEN a shared counter is unavailable for a caller requiring shared state and requesting fail-closed enforcement
- THEN the existing helper returns 503 and the mutation is never executed based on a per-process count.

##### Scenario: A caller allows local insurance

- WHEN the provider fails for a limit eligible for existing-style local insurance
- THEN the host uses a bounded per-process limiter if available. If insurance also fails, the caller retains its existing degraded-result policy.

## 📝 Architecture

- **Registration and startup.** Add a server-only `src/providers/rate-limit.ts` manifest and an optional `OM_RATE_LIMIT_PROVIDER` selector to the app and standalone template. A registration carries a stable ID, contract version, typed settings and a literal lazy import. Unset keeps `RATE_LIMIT_STRATEGY` and `REDIS_URL` behavior intact. Existing explicit test opt-out or `RATE_LIMIT_ENABLED=false` skips provider loading. An explicit provider name takes precedence over the legacy strategy while enforcement is on. Validate the selector and prepare the singleton before request handlers can use it in both bootstrap modes. Do not let explicit configuration failure fall into the nullable legacy boot path. Close process-owned resources on shutdown.
- **Store contract.** Scope one operation to an opaque bucket key, a host-provided normalized limit, and the requested points or explicit block duration. Support `consume`, `get`, `delete`, `penalty`, `reward`, `block`, `healthcheck` and terminal `close`. For a successful operation return enough information for the host to build the existing result. Freeze stock boundary cases with characterization before deciding their normalized unit conventions. Pin timeout handling, zero-duration limits, explicit block lifetime, expiry reset, weight, reward under a block and read/delete semantics in conformance. Treat an uncertain write as unavailable without retrying a possibly consumed quota.
- **Host policy.** Keep client identity, trusted proxy depth, compound-key derivation, declared limit, fallback eligibility and HTTP responses in the host. For opted-in stores, derive opaque keys using a deployment-scoped keyed digest of the host's canonical prefix and identifier, so stores and logs never need raw IP addresses or identifiers. Distribute the same namespace and digest key to all enforcement replicas. Keep `sharedEnabled` stable as a configured capability during outages, independent of health, so callers such as cart keep requiring a shared budget. Permit bounded local insurance only when the caller's policy allows it. Preserve stock caller behavior with provider absent.
- **PostgreSQL package.** Ship its migration and provisioning documentation with the optional package. Use a dedicated managed pool with a bounded connection budget, statement timeout and short lock wait. Each operation runs against one counter row. Compute expiration relative to database time inside the serialized update, with a unique bucket key and committed-result return. Expired reads return absent regardless of cleanup lag. Delete old rows in bounded batches by indexed expiry, using a shared operator maintenance task. Guard cleanup against concurrent refresh. Exercise production-shaped contention and high-cardinality load before qualification. The database role owns or accesses only the provider table, and the pool may use a separate database endpoint to isolate application traffic.

## 📝 Data Model

The PostgreSQL provider owns one operational table for bucket state. Its unique key is deployment namespace and opaque bucket identifier. Store consumed points, window expiry and optional blocked-until time. Index the later of the two expiries for cleanup so active blocks are retained. The provider has no foreign keys into application data. Apply its additive DDL before selection using the operator migration path. Existing installations and memory/Redis deployments need no migration.

## 📝 API Contracts

`RateLimiterService`, its DI key, public method signatures and `RateLimitResult` remain stable. Existing route metadata, HTTP paths, 429 headers, fail-closed 503 and enabled/disabled logic keep their semantics. Expose sanitized startup and outage state through the existing process readiness and telemetry channels. No request-facing provider identifier, IP data, secret, bucket key or database detail is exposed. There is no operator write API.

## 📝 Migration & Backward Compatibility

Pre-stage the package, store schema and matching deployment settings. Drain enforcement traffic or protect the switchover at ingress while replicas restart as one cohort. A backend or digest-key change starts a fresh enforcement window. Accounts still have their existing durable authentication controls. Where previous transient blocks must keep their full duration, hold the old backend until those windows expire before cutover. Roll back with the same coordinated drain and existing configuration. Do not mix active backends across replicas or import counters in the first release.

## 📝 Edge Cases & Failure Scenarios

| Condition | Handling | Residual risk |
| --- | --- | --- |
| Timeout after the store may have committed | Return unavailable, with no second shared attempt. Use the existing endpoint policy and record a bounded diagnostic. | A retry from the caller may consume another point. |
| Hot shared bucket | Serialize by bucket, bound the database wait and preserve fail-closed behavior where requested. | Access can be temporarily unavailable under contention. |
| Cleanup races with a new request | Remove only a still-expired version inside the delete operation. The decision path handles expiry independently. | Delayed cleanup can temporarily increase disk usage. |
| Feature is disabled | Follow the stock disabled-result path, with no provider package loading. Existing route-level exceptions continue to be characterized. | Operators must keep the same enabled setting on all replicas. |
| Credentials or digest key changed on a subset of replicas | Treat cutover as a cohort operation with a deployment runbook and acceptance probe across all replicas. | Mixed configuration outside the runbook consumes multiple budgets. |

## 📝 Risks & Impact Review

The highest risks are undercounting when error handling changes, consuming too many PostgreSQL connections and growing the counter table during traffic bursts. Preserve required-shared checks, cap the new pool, expose healthy/unavailable state, and qualify sustained contention and expiry cleanup. Do not make PostgreSQL a default. Run connection-budget checks against the actual number of limiter processes.

## 📝 Integration coverage

| Surface | Required coverage |
| --- | --- |
| Catch-all dispatcher | Run the existing rate-limit probe against two web processes. Verify window expiry, 429 headers and no response leakage across scopes. |
| Auth login and password reset | Exercise existing compound policies, reset on successful login, exhausted versus unavailable behavior, and control paths with rate limiting disabled. Use owned staff fixtures. |
| Cart mutation and promotion routes | Exercise healthy shared enforcement, an unavailable required-shared store, no mutation on fail-closed 503 and recovery. Seed only test-scoped carts and promotions. |
| Provider and package | Run a packed standalone install with and without the selected package, including bootstrap precedence, non-leaky diagnostics, concurrent operations under duplicates/expiry, shutdown, and database failure against real PostgreSQL. |

Fixtures are created and removed in the test. The characterization suite retains memory and Redis coverage in both bootstrap modes.

## 📋 Phasing

1. Preserve and characterize existing policy, then accept an opt-in provider behind the current service.
2. Ship the PostgreSQL package after two-replica and load qualification.

## 📋 Implementation Plan

1. Add characterization coverage at the limiter facade and router/handler boundaries for memory and Redis. Freeze fallback decisions, disabled behavior and public response headers before changing call paths.
2. Add registration, shared-store facade and lifecycle. Qualify a packed fixture adapter and verify direct and DI consumers. Keep stock selection and default builds passing.
3. Add the separate PostgreSQL package and provisioning. Run the conformance suite for atomic operations and cutover smoke tests against a two-web-replica fixture. Test pool ceilings, outage and recovery, and bounded cleanup. Publish the selection and rollback runbook.
4. Archive the Delta into `.ai/specs/capabilities/distributed-rate-limit-providers.md` on the implementation PR.

## 📝 Final Compliance Report

The proposal preserves the public HTTP and limiter contracts, keeps rate-limit policy and identity in the host, and keeps provider storage separate from tenant data models. Deployment selection is additive. The tests listed here are implementation acceptance criteria.

## Changelog

- 2026-12-07: Proposed app-owned rate-limit store selection and an opt-in PostgreSQL backend with explicit failure and cutover semantics.
