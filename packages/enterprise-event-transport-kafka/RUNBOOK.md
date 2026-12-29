# Apache Kafka browser event transport operations

## Provision

1. Pre-provision a dedicated short-retention broadcast topic per deployment (do not rely on `auto.create.topics.enable`):
   - Recommended retention: `5–15 minutes` (`retention.ms=600000`, `cleanup.policy=delete`).
   - Partitions: `1–4` partitions are sufficient for browser fan-out; replicas dynamically discover added partitions every `metadataRefreshMs` (default `60_000 ms`).
   - Zero consumer groups are created or committed on the cluster, avoiding `__consumer_offsets` metadata leaks and preserving compatibility with Azure Event Hubs' 20-consumer-group cap.
2. Record the broker-reported Kafka Metadata `cluster_id` and set `expectedClusterId` in `src/providers/event-transport.ts` so every web and worker process fails closed on cluster mismatch.
3. Provision least-privilege Kafka ACLs:
   - **Publishers (web + workers)**: `DESCRIBE` + `WRITE` on the broadcast topic.
   - **Web SSE subscribers**: `DESCRIBE` + `READ` on the broadcast topic (no Group ACLs required).

## Cut over and rollback

1. Deploy `src/providers/event-transport.ts` and `yarn generate` output to all web, worker, and CLI processes first with `OM_BROWSER_EVENT_TRANSPORT` still unset.
2. Perform a coordinated rollout setting `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_BROWSER_EVENT_TRANSPORT=@open-mercato/enterprise-event-transport-kafka` across all participating web and worker processes. Mixed browser transport configurations can miss live browser hints; there is no automatic fallback to PostgreSQL.
3. Private cross-process coordination (`crossProcessBroadcast`, e.g. Documents collaboration sidecar) remains on PostgreSQL at all times and requires no cutover.
4. To roll back, unset `OM_BROWSER_EVENT_TRANSPORT` across all web and worker processes; connected browsers reconnect automatically and perform scoped refetches.

## Respond to incidents

- **Broker outage / disconnect**: Web replicas transition the browser lane to `unavailable`, close active `/api/events/stream` and `/api/customer_accounts/portal/events/stream` connections, and return `503` on new SSE requests until Kafka connectivity and manual partition assignment recover. Browser hooks retry with exponential backoff and emit reconnect signals on recovery so supported views refresh from authoritative API reads.
- **Private lane independence**: Documents collaboration access revocations continue delivering over PostgreSQL even while Kafka is unavailable.
- **Cluster identity mismatch**: When `expectedClusterId` does not match broker metadata on startup or reconnect, the client fails closed permanently (`unavailable`) until operator remediation.

## Re-run qualification

Requires Docker with a local port mapper reachable at `127.0.0.1`:

```bash
yarn workspace @open-mercato/enterprise-kafka-kit build
yarn workspace @open-mercato/enterprise-event-transport-kafka build
yarn workspace @open-mercato/enterprise-event-transport-kafka typecheck
yarn workspace @open-mercato/enterprise-event-transport-kafka test
yarn workspace @open-mercato/enterprise-event-transport-kafka test:containers
```
