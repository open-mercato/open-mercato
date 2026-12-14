// Register an optional browser-lane event transport provider in src/providers/event-transport.ts
// and select it across all web and worker processes with OM_BROWSER_EVENT_TRANSPORT.
// Leave OM_BROWSER_EVENT_TRANSPORT unset to keep the stock PostgreSQL LISTEN/NOTIFY bridge.
// Private coordination events (`crossProcessBroadcast`) always stay on PostgreSQL.

/*
import { defineEventTransportRegistration } from '@open-mercato/events/transport'
import kafkaEventTransportMetadata from '@open-mercato/enterprise-event-transport-kafka/package.json' with { type: 'json' }

export const eventTransportProviders = [
  // Optional Enterprise Apache Kafka browser event transport
  // (requires OM_ENABLE_ENTERPRISE_MODULES=true and
  // OM_BROWSER_EVENT_TRANSPORT=@open-mercato/enterprise-event-transport-kafka):
  defineEventTransportRegistration({
    packageMetadata: kafkaEventTransportMetadata,
    load: () =>
      import('@open-mercato/enterprise-event-transport-kafka').then(
        ({ eventTransport }) => eventTransport,
      ),
    settings: () => ({
      brokers: (process.env.KAFKA_BROKERS ?? '').split(',').map((b) => b.trim()).filter(Boolean),
      expectedClusterId: process.env.KAFKA_CLUSTER_ID ?? '',
      tls: true,
      auth: {
        sasl: {
          mechanism: 'scram-sha-512',
          usernameEnv: 'KAFKA_EVENT_TRANSPORT_USER',
          passwordEnv: 'KAFKA_EVENT_TRANSPORT_PASS',
        },
      },
      topic: process.env.KAFKA_BROWSER_EVENTS_TOPIC ?? 'om.prod.browser-events',
      namespace: process.env.KAFKA_BROWSER_EVENTS_NAMESPACE ?? 'prod',
      metadataRefreshMs: 60_000,
      publishTimeoutMs: 3_000,
    }),
  }),
]
*/
