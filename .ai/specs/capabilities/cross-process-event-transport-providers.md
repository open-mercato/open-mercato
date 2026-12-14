# Capability: cross-process-event-transport-providers

Enables Open Mercato deployments to register and select an optional npm provider (`src/providers/event-transport.ts`, `OM_BROWSER_EVENT_TRANSPORT`) for live staff and customer portal browser SSE fan-out while preserving stock PostgreSQL `LISTEN/NOTIFY` as the default and keeping private cross-process coordination (`crossProcessBroadcast`, such as Documents collaboration revocations) isolated on PostgreSQL.

> **Provider scope note:** The OSS host contract (`@open-mercato/events/transport`), CLI generator (`event-transport-providers.generated.ts`), browser/private lane isolation in `packages/events/src/bridge.ts`, SSE `503` disconnect recovery, and EventSource retry verification are implemented and proven against `@open-mercato/enterprise-event-transport-kafka`. A first-party OSS Core NATS provider package remains deferred to a follow-up PR.

## Requirement: Explicit app-owned browser transport
The event bridge SHALL load the browser transport registered in `src/providers/event-transport.ts` and selected via `OM_BROWSER_EVENT_TRANSPORT`, validate its registration, edition gate (`OM_ENABLE_ENTERPRISE_MODULES=true` for `enterprise`), settings, and nonempty deployment namespace, and surface sanitized readiness and reconnect state.

### Scenario: A worker publishes a browser broadcast
- WHEN a worker, two web replicas, and the staff and portal streams share a configured browser transport and namespace
- THEN each replica receives the broadcast once from that path, suppresses its own echo via `originInstanceId`, re-verifies browser/portal event classification on receipt, and delivers it only to streams authorized for the declared event and audience

### Scenario: A selected transport cannot start
- WHEN a configured browser transport is missing, invalid, unactivated, or unavailable before readiness
- THEN the processes using the bridge report that selection as unavailable and never silently switch their browser traffic to PostgreSQL

## Requirement: Browser subscription recovery
The event bridge SHALL re-establish authorized browser streams after a provider subscription gap and allow active consumers to refresh from authoritative scoped reads.

### Scenario: Web transport disconnects
- WHEN an active web subscriber loses its broker subscription
- THEN existing staff (`/api/events/stream`) and portal (`/api/customer_accounts/portal/events/stream`) SSE streams for that process close, new streams on the opted-in browser lane return `503` until transport readiness, and reconnected clients retry with backoff and trigger their reconnect refresh path after authorization succeeds

### Scenario: Private event during an alternate browser transport outage
- WHEN a private document coordination event (`crossProcessBroadcast: true`) is emitted while the alternate browser transport is unavailable
- THEN the event still uses PostgreSQL and reaches private-lane listeners (`{ lane: 'private' }`, such as the Documents sidecar), while staff and portal streams never receive it and processes configured with an alternate browser transport ignore browser-class envelopes from PostgreSQL even during disconnect

Source: .ai/specs/2026-12-07-cross-process-event-transport-providers.md
