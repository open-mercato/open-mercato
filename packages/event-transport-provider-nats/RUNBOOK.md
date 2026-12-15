# Core NATS Event Transport Runbook

Operational guide for running `@open-mercato/event-transport-provider-nats` (`open-mercato/nats`) across multi-replica Open Mercato deployments.

## Least-Privilege Subject ACLs

One deployment namespace maps to one exact NATS subject:

```text
<subjectPrefix>.<namespace>   # default: om.events.browser.<namespace>
```

Configure separate NATS principals (or NKey/JWT accounts) per deployment namespace so deployments cannot cross-publish or snoop on another environment:

```text
# Worker / scheduler / CLI publisher principal (publish only)
permissions: {
  publish: { allow: ["om.events.browser.prod"] }
  subscribe: { deny: [">"] }
}

# Web replica principal (publish + subscribe on exact subject only)
permissions: {
  publish: { allow: ["om.events.browser.prod"] }
  subscribe: { allow: ["om.events.browser.prod"] }
}
```

Do not grant wildcard publish or subscribe permissions (`*` or `>`).

## TLS & Authentication

- Non-loopback endpoints (`tls://nats.internal:4222`) require TLS with certificate verification enabled. Plaintext `nats://` is allowed only on strict loopback hosts (`localhost`, `127.0.0.1`, `[::1]`).
- Never embed credentials in `OM_NATS_SERVERS`. Supply exactly one authentication method via server-only environment variables (`OM_NATS_TOKEN`, `OM_NATS_USER` + `OM_NATS_PASS`, `OM_NATS_NKEY_SEED`, or `OM_NATS_CREDS_FILE`).

## All-Process Cutover (PostgreSQL → Core NATS)

Mixed active browser transport configurations can drop live fan-out between replicas because processes using Core NATS ignore browser envelopes from PostgreSQL.

1. Deploy the application build containing the `src/providers/event-transport.ts` registration to **all** web replicas, workers, schedulers, and CLI hosts with `OM_BROWSER_EVENT_TRANSPORT` still unset.
2. Verify broker connectivity and subject ACLs in a staging namespace using:

   ```bash
   OM_BROWSER_EVENT_TRANSPORT=open-mercato/nats \
   OM_EVENT_TRANSPORT_NAMESPACE=prod \
   OM_NATS_SERVERS=tls://nats.internal:4222 \
   yarn mercato events transport-status --json
   ```

   Confirm `state: "ready"` for both the browser lane and `privateLane` (`open-mercato/postgres`).
3. Set `OM_BROWSER_EVENT_TRANSPORT=open-mercato/nats`, `OM_EVENT_TRANSPORT_NAMESPACE=<deployment>`, and `OM_NATS_*` across all web, worker, scheduler, and CLI processes as a coordinated rollout.
4. Keep the Documents collaboration sidecar on PostgreSQL (`crossProcessBroadcast` always uses PostgreSQL independently of `OM_BROWSER_EVENT_TRANSPORT`).

## Rollback (Core NATS → PostgreSQL)

1. Unset `OM_BROWSER_EVENT_TRANSPORT` (or set `OM_BROWSER_EVENT_TRANSPORT=open-mercato/postgres`) across all web, worker, scheduler, and CLI processes in a coordinated restart.
2. Active browser tabs automatically reconnect to `/api/events/stream` and `/api/customer_accounts/portal/events/stream` and trigger their scoped refetch handlers.
3. No database migration, schema change, or queue drain is required.

## Failure & Recovery Behavior

- **Broker outage**: active web SSE streams close immediately, new SSE stream requests return `503` (`Retry-After: 2`) until Core NATS reconnects and flushes the subscription, and browser `EventSource` hooks retry with backoff and emit `om:bridge:reconnected` / `om:portal:bridge:reconnected` so data consumers refetch authoritative scoped reads.
- **Private coordination & durable queues**: `crossProcessBroadcast` (Documents forced-close revocations) and persistent `events` queue subscribers remain completely independent of Core NATS availability.
- **No replay guarantee**: Core NATS is live-only. One-off transient notifications emitted during a broker gap are not replayed; authoritative state refreshes on reconnect.
