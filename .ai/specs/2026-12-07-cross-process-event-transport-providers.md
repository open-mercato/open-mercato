# Cross-process event transport providers

Extends: .ai/specs/2026-07-08-documents-collaborative-editor.md

Extends: .ai/specs/enterprise/2026-11-24-enterprise-queue-providers.md

## 📝 TLDR

Operators running several Mercato processes can use a separately installed npm provider for live staff and portal event fan-out. PostgreSQL remains the default. The first release qualifies Core NATS for browser fan-out and retains PostgreSQL for private coordination events such as document access revocations.

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| Which traffic can move first? | Staff and portal broadcasts | The browser can reconnect and refresh. Private coordination can close rooms and suppress stale writes, and calls for a separate recovery design. |
| Which alternative proves the contract? | Core NATS | Native broadcast to all active subscribers is a fit for deployments already running a broker. The PostgreSQL adapter remains the compatible baseline. |
| Is a settings screen needed? | Deployment registration and operator diagnostics | The transport is managed by deployment staff and can change only with a coordinated restart. |

## 📝 Overview

The event bus distinguishes in-process subscribers, persistent queue delivery, and cross-process broadcasts. The bridge currently puts staff, portal, and private events on the PostgreSQL `om_event_bridge` channel. The three delivery mechanisms have different requirements. This spec changes the transport available to the browser-facing bridge path. The durable `events` queue, subscriber declarations and execution, document collaboration's separate Yjs replication, and browser replay belong to their existing designs.

## 📝 Problem Statement

The bridge provisions a publisher pool and a persistent listener from the application database URL. Client updates, progress and portal invalidations therefore use the primary database even when an operator already has infrastructure for fan-out. Swapping the transport mechanically would also move the Documents sidecar's forced-close notifications and could miss revocations. [Bridge](../../packages/events/src/bridge.ts) · [Event rules](../../packages/events/AGENTS.md#private-cross-process-coordination) · [Documents sidecar](../../packages/documents/server/documents-collab-server.ts)

## 📝 Proposed Solution

Move PostgreSQL connection mechanics behind a stock transport package and preserve the existing `publishCrossProcessEvent` and `registerCrossProcessEventListener` exports. Offer optional app registration for browser fan-out, with one first-party Core NATS package. Keep route classification, serialization, authorization, listeners, and failure handling in the events host. Browser broadcasts take one active path. Private coordination continues on the existing PostgreSQL channel, including when a browser transport is explicitly selected.

PostgreSQL registers listeners per session and documents the startup/reconciliation race. Core NATS delivers to active interested subscribers and has no replay. It fits browser hints if reconnect causes a scoped refetch, and subscribers must each receive a copy rather than join a queue group. Redis Pub/Sub offers similar live delivery. Core NATS is the one alternate implementation in scope. [PostgreSQL LISTEN](https://www.postgresql.org/docs/18/sql-listen.html) · [Core NATS](https://docs.nats.io/learn/core-nats/) · [Redis Pub/Sub](https://redis.io/docs/latest/develop/pubsub/)

## 📝 Delta

### Capability: cross-process-event-transport-providers

#### ADDED Requirement: Explicit app-owned browser transport

The event bridge SHALL load the browser transport registered and selected by the application, validate its settings, and surface sanitized readiness and reconnect state.

##### Scenario: A worker publishes a browser broadcast

- WHEN a worker, two web replicas, and the staff and portal streams share a configured transport and namespace
- THEN each replica receives the broadcast once from that path, and the host delivers it only to streams authorized for the declared event and audience.

##### Scenario: A selected transport cannot start

- WHEN a configured browser transport is missing, invalid, or unavailable before readiness
- THEN the processes using the bridge report that selection as unavailable and never silently switch their browser traffic to PostgreSQL.

#### ADDED Requirement: Browser subscription recovery

The event bridge SHALL re-establish authorized browser streams after a provider subscription gap and allow active consumers to refresh from authoritative scoped reads.

##### Scenario: Web transport disconnects

- WHEN an active web subscriber loses its broker subscription
- THEN the existing staff and portal streams for that process close, new streams on the opted-in browser lane return 503 until transport readiness, and reconnected clients take the supported refresh path after authorization succeeds.

##### Scenario: Private event during an alternate browser transport outage

- WHEN a private document coordination event is emitted while the alternate browser transport is unavailable
- THEN the event still uses PostgreSQL and can reach the authorized Documents sidecar. Staff and portal streams do not receive it.

## 📝 Architecture

- **Registration.** Add a server-side `src/providers/event-transport.ts` manifest and `OM_BROWSER_EVENT_TRANSPORT` selector for the monorepo and standalone template. A registration includes the versioned package identity, typed settings callback and literal lazy load. An explicit alternate selection requires a nonempty deployment namespace. The generated registry records the app export without running it. Resolve before the first publish or subscribe in each bridge-capable web, worker, scheduler or CLI process. The Documents sidecar is a private listener and retains its PostgreSQL selection.
- **Transport boundary.** Version 1 accepts a host-owned bounded serialized message through `publish`, returns an unsubscribe handle and connection state through `subscribe`, reports readiness, and releases sockets and timers through terminal `close`. It distinguishes an accepted local publish from a delivered event. It does not expose host DI, request authentication or subscriber capabilities to packages. The NATS package maps one validated deployment namespace to an exact subject, uses TLS and least-privilege publish/subscribe permissions, avoids queue groups and bounds disconnected buffering. Use a sanitized error for ambiguous publishes and no hidden retry after an ambiguous acknowledgement.
- **Host authority.** Use the existing declaration checks, canonical tenant context, envelope limits and receiver-side audience checks before handing off an event. The alternate lane accepts declared browser/portal envelopes only and checks that classification again on receipt before invoking the unchanged listener API. Retain the 7,000-byte envelope limit and existing truncation behavior, with no private detail copied to the broker. Keep same-process echo suppression by instance ID, the browser payload limit, and coalescing. A process using the alternate transport ignores browser-class envelopes arriving from PostgreSQL, even during disconnect. Unknown or invalid classifications cannot become browser broadcasts.
- **Consumers and lifecycle.** Preserve `registerCrossProcessEventListener` and unsubscribe semantics. Internal staff, portal, and Documents consumers can register their known event class to avoid unnecessary connections. Raw listeners retain the existing default of receiving all eligible classes. Initialize one resource set per process and lane, share concurrent startup, and detach on shutdown. The stock adapter keeps `configureDatabaseTransport` and its enterprise lifecycle hooks. For the opted-in browser lane, add process signals for the subscription becoming unavailable and rejoining. Preserve current PostgreSQL stream lifecycle when the selector is unset. Close affected client streams, then reuse the existing staff and portal EventSource retry loops and their reconnect signals to trigger a scoped refetch in supported data consumers after rejoin. Verify that an initial 503 follows the retry path in both hooks. The existing reconnect convention is documented in the [staff hook](../../packages/ui/src/backend/injection/eventBridge.ts) and [portal hook](../../packages/ui/src/portal/hooks/usePortalEventBridge.ts). A reconnect grants no replay guarantee. Verify any consumers requiring every occurrence and document their previous best-effort behavior. The private listener lifecycle is independent.

## 📝 Data Model

No entities, schema, retained events or persistent offsets are introduced. Alternate broker messages use the existing bounded logical envelope. Brokers are trusted deployment infrastructure. Disconnect diagnostics contain transport ID, lane and health state. Credentials, payloads, tenant or user identifiers, and broker address strings stay out of public errors and low-cardinality metrics.

## 📝 API Contracts

Preserve the public event IDs, `emit` options, bridge listener callback, and SSE paths and authorization. Explicitly configured alternate-transport startup failure returns 503 from the existing SSE paths while unavailable. Existing clients use their bridge hooks to retry EventSource connections. Recovery signaling stays in the client bridges, with no provider selector or event replay API. The implementation documents the package manifest/selector and the `publish`, `subscribe`, `healthcheck`, `close` handles in the events package.

## 📝 Migration & Backward Compatibility

The selector being unset leaves the single PostgreSQL channel, envelope wire format, legacy-only sidecar and in-process behavior compatible. Install and deploy registration code to all participating processes before enabling it. Switch all browser publishers and web readers as a coordinated deployment. Mixed active browser transport configurations can lose fan-out. Roll back by switching all of them back to PostgreSQL and allowing clients to reconnect and refetch. The durable queue, private channel and database rows require no migration. No dual publish or automatic transport fallback.

## 📝 Edge Cases & Failure Scenarios

| Condition | Handling | Residual risk |
| --- | --- | --- |
| NATS subscribe succeeds after a disconnect | Signal readiness only after subscription is active. Reconnect and authorize browser streams and refetch. | One-off toasts during the gap can be missed. |
| A process publishes during a disconnect | Bound the operation, record a sanitized unavailable signal and preserve existing host mutation behavior. | No delivery promise for the missed browser hint. |
| Invalid scope or oversized data | Validate classification and trusted scope in host. Retain existing bounded truncation and drop rules. | A hint can be discarded. |
| Broker subject or deployment namespace misconfigured | Reject malformed selection at startup and require deployment-level ACLs scoped to the exact subject. | A trusted operator who attaches the wrong shared namespace can still misroute traffic. Verify isolation before cutover. |
| Alternate broker times out or is misconfigured | Keep private PostgreSQL bridge and persistent subscriber delivery independent. | Primary database availability is still required for private events. |

## 📝 Risks & Impact Review

Browser reconnection, publishing during a gap, and unsupported per-occurrence listeners are high-impact semantics. Qualify the adapter with two web replicas, a separate publisher and the Documents sidecar before recommending cutover. A real-broker test must exercise subscriber readiness, distinct namespaces, local-plus-remote delivery, disconnect and rejoin. Compare database connections and bridge notification traffic against the PostgreSQL fixture under bursty progress events. Confirm the alternate package remains optional in packed standalone builds.

## 📝 Integration coverage

| Surface | Required coverage |
| --- | --- |
| Staff `/api/events/stream` and portal `/api/customer_accounts/portal/events/stream` | Existing auth and scope narrowing, authorized and unauthorized broadcasts, private exclusion, one copy per replica, 503 while explicitly unavailable and refresh after reconnect. |
| Documents sidecar | With an alternate broker down, use the existing fixture flow to unshare a document and verify its room closes and cannot store a stale state. Verify sidecar-only old bootstrap. |
| Persistent `events` subscriber | Emit a persistent event with a browser declaration and verify the queue path remains independently delivered. |
| Package/runtime | Pack a standalone app with a user-supplied driver and with the legacy default. Exercise web read, worker publish, shutdown and namespace isolation against real PostgreSQL and Core NATS containers. |

Implementation tests use fixture-created organizations, users, roles and documents, with teardown and no demo assumptions.

## 📋 Phasing

1. Preserve and qualify the PostgreSQL path while introducing explicit browser-transport registration.
2. Qualify Core NATS, shared stream recovery and rollout documentation.

## 📋 Implementation Plan

1. Characterize scoped fan-out, routing, truncation, coalescing, sidecar forced-close and listener lifecycle on the PostgreSQL bridge. Extract the adapter with parity and preserve existing event exports. Run real PostgreSQL bridge integration tests.
2. Add registration, startup guards, stream recovery and diagnostics together. Qualify an independently installable test driver before exposing an external selection. Run packed standalone lifecycle, browser recovery and bootstrap tests, including private lane independence.
3. Add the Core NATS package and qualify it against the same recovery contract. Run the staff, portal, sidecar, broker-reconnect and durable-subscriber suites, then record throughput and database connection comparison. Document cutover and roll back using the same two-replica fixture.
4. Archive the Delta into `.ai/specs/capabilities/cross-process-event-transport-providers.md` on the implementation PR.

## 📝 Final Compliance Report

The proposal preserves the public bridge listener and event identifiers, derives routing and tenant scope in the host, and keeps browser and sidecar consumers scoped. The design has no UI control or schema change. Packaged, real-broker and browser verification are implementation acceptance criteria.

## Changelog

- 2026-12-07: Proposed explicit npm browser fan-out transport, independent private coordination and two-replica recovery coverage.
