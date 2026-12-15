# Apache Kafka browser event transport provider

This Open Mercato Enterprise package implements the v1 browser-lane cross-process event transport contract (`@open-mercato/events/transport`, `contractVersion: 1`, `edition: "enterprise"`) on Apache Kafka.

It fans out live `clientBroadcast` (staff `/api/events/stream`) and `portalBroadcast` (customer portal `/api/customer_accounts/portal/events/stream`) envelopes across web replicas using **group-less manual partition assignment** (`metadata()` + `listOffsets(LATEST)` + direct `fetch()`, zero consumer groups created, zero offset commits), while keeping private coordination (`crossProcessBroadcast`, such as the Documents collaboration sidecar) isolated on PostgreSQL.

Install the provider from the commercial distribution for your Open Mercato release, set `OM_ENABLE_ENTERPRISE_MODULES=true`, and register it in `src/providers/event-transport.ts`:

```typescript
import { defineEventTransportRegistration } from '@open-mercato/events/transport'
import kafkaEventTransportMetadata from '@open-mercato/enterprise-event-transport-kafka/package.json' with { type: 'json' }

export const eventTransportProviders = [
  defineEventTransportRegistration({
    packageMetadata: kafkaEventTransportMetadata,
    load: () =>
      import('@open-mercato/enterprise-event-transport-kafka').then(
        ({ eventTransport }) => eventTransport,
      ),
    settings: () => ({
      brokers: ['kafka-1.internal:9093'],
      expectedClusterId: 'REPLACE_WITH_BROKER_CLUSTER_ID',
      tls: true,
      auth: {
        sasl: {
          mechanism: 'scram-sha-512',
          usernameEnv: 'KAFKA_EVENT_TRANSPORT_USER',
          passwordEnv: 'KAFKA_EVENT_TRANSPORT_PASS',
        },
      },
      topic: 'om.prod.browser-events',
      namespace: 'prod',
      metadataRefreshMs: 60_000,
      publishTimeoutMs: 3_000,
    }),
  }),
]
```

Run `yarn generate` and select the provider across all web and worker processes with:

```dotenv
OM_ENABLE_ENTERPRISE_MODULES=true
OM_BROWSER_EVENT_TRANSPORT=@open-mercato/enterprise-event-transport-kafka
```

TLS defaults to `true`; `tls: false` is accepted only when every broker in `brokers` is strict loopback (`localhost`, `127.0.0.1`, or `[::1]`). Leave `OM_BROWSER_EVENT_TRANSPORT` unset to continue using the stock PostgreSQL `LISTEN/NOTIFY` bridge.

See [RUNBOOK.md](RUNBOOK.md) for provisioning, cutover, incident response, and qualification commands.
