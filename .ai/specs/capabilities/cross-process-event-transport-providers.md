# Capability: cross-process-event-transport-providers

Enables Open Mercato deployments to use the default packaged PostgreSQL `LISTEN/NOTIFY` provider (`@open-mercato/event-transport-provider-postgres`, enabled by default in `src/providers/event-transport.ts`) or register and select an optional npm provider (`@open-mercato/event-transport-provider-nats`, `@open-mercato/enterprise-event-transport-kafka`, or a third-party `@open-mercato/events/transport` v1 package) via `OM_BROWSER_EVENT_TRANSPORT` for live staff and customer portal browser SSE fan-out, while keeping private cross-process coordination (`crossProcessBroadcast`, such as Documents collaboration revocations) isolated on PostgreSQL.

## Requirement: Explicit app-owned browser transport
The event bridge SHALL load the browser transport registered in `src/providers/event-transport.ts` and selected via `OM_BROWSER_EVENT_TRANSPORT` (defaulting to the registered `@open-mercato/event-transport-provider-postgres` package when unset or `open-mercato/postgres`), validate its registration, edition gate (`OM_ENABLE_ENTERPRISE_MODULES=true` for `enterprise`), settings, and nonempty deployment namespace, and surface sanitized readiness and reconnect state (including via `mercato events transport-status`).

### Scenario: A worker publishes a browser broadcast
- WHEN a worker, two web replicas, and the staff and portal streams share a configured browser transport (such as `@open-mercato/event-transport-provider-nats` or `@open-mercato/event-transport-provider-postgres`) and namespace
- THEN each replica receives the broadcast once from that path, suppresses its own echo via `originInstanceId`, re-verifies browser/portal event classification on receipt, and delivers it only to streams authorized for the declared event and audience

### Scenario: A selected transport cannot start
- WHEN a configured alternate browser transport is missing, invalid, unactivated, or unavailable before readiness
- THEN the processes using the bridge report that selection as unavailable and never silently switch their browser traffic to PostgreSQL

## Requirement: Browser subscription recovery
The event bridge SHALL re-establish authorized browser streams after a provider subscription gap and allow active consumers to refresh from authoritative scoped reads.

### Scenario: Web transport disconnects
- WHEN an active web subscriber loses its broker subscription
- THEN existing staff (`/api/events/stream`) and portal (`/api/customer_accounts/portal/events/stream`) SSE streams for that process close, new streams on the opted-in browser lane return `503` until transport readiness, and reconnected clients retry with backoff and trigger their reconnect refresh path after authorization succeeds

### Scenario: Private event during an alternate browser transport outage
- WHEN a private document coordination event (`crossProcessBroadcast: true`) is emitted while the alternate browser transport is unavailable
- THEN the event still uses PostgreSQL (`@open-mercato/event-transport-provider-postgres`) and reaches private-lane listeners (`{ lane: 'private' }`, such as the Documents sidecar), while staff and portal streams never receive it and processes configured with an alternate browser transport ignore browser-class envelopes from PostgreSQL even during disconnect

Source: .ai/specs/2026-12-07-cross-process-event-transport-providers.md
