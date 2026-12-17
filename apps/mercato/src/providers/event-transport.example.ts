// Register cross-process browser-lane event transport providers in
// src/providers/event-transport.ts and select an alternate transport across all
// web, worker, scheduler, and CLI processes with OM_BROWSER_EVENT_TRANSPORT.
//
// `@open-mercato/event-transport-provider-postgres` (`open-mercato/postgres`) is
// enabled by default when OM_BROWSER_EVENT_TRANSPORT is unset.
// Private coordination events (`crossProcessBroadcast`) always stay on PostgreSQL.

/*
import { defineEventTransportRegistration } from '@open-mercato/events/transport'
import postgresEventTransportMetadata from '@open-mercato/event-transport-provider-postgres/package.json' with { type: 'json' }
import natsEventTransportMetadata from '@open-mercato/event-transport-provider-nats/package.json' with { type: 'json' }
import kafkaEventTransportMetadata from '@open-mercato/enterprise-event-transport-kafka/package.json' with { type: 'json' }

export const eventTransportProviders = [
  // Default PostgreSQL LISTEN/NOTIFY event transport (enabled when OM_BROWSER_EVENT_TRANSPORT is unset
  // or set to open-mercato/postgres):
  defineEventTransportRegistration({
    packageMetadata: postgresEventTransportMetadata,
    load: () =>
      import('@open-mercato/event-transport-provider-postgres').then(
        ({ eventTransport }) => eventTransport,
      ),
    settings: () => ({}),
  }),

  // Optional OSS Core NATS browser event transport
  // (install @open-mercato/event-transport-provider-nats, then set
  // OM_BROWSER_EVENT_TRANSPORT=open-mercato/nats, OM_EVENT_TRANSPORT_NAMESPACE=prod,
  // and OM_NATS_SERVERS=tls://nats.internal:4222):
  defineEventTransportRegistration({
    packageMetadata: natsEventTransportMetadata,
    load: () =>
      import('@open-mercato/event-transport-provider-nats').then(
        ({ eventTransport }) => eventTransport,
      ),
    settings: () => ({
      servers: (process.env.OM_NATS_SERVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      namespace: process.env.OM_EVENT_TRANSPORT_NAMESPACE ?? '',
      ...(process.env.OM_NATS_TOKEN ? { token: process.env.OM_NATS_TOKEN } : {}),
      ...(process.env.OM_NATS_USER && process.env.OM_NATS_PASS
        ? { user: process.env.OM_NATS_USER, pass: process.env.OM_NATS_PASS }
        : {}),
      ...(process.env.OM_NATS_TLS_CA_FILE
        ? {
            tls: {
              enabled: true,
              caFile: process.env.OM_NATS_TLS_CA_FILE,
              ...(process.env.OM_NATS_TLS_CERT_FILE ? { certFile: process.env.OM_NATS_TLS_CERT_FILE } : {}),
              ...(process.env.OM_NATS_TLS_KEY_FILE ? { keyFile: process.env.OM_NATS_TLS_KEY_FILE } : {}),
            },
          }
        : {}),
    }),
  }),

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
