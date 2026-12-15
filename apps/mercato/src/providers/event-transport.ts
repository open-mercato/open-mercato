import { defineEventTransportRegistration, type EventTransportRegistration } from '@open-mercato/events/transport'
import postgresEventTransportMetadata from '@open-mercato/event-transport-provider-postgres/package.json' with { type: 'json' }

// Browser event transport providers registered by the consuming application.
// Registration is static and side-effect free so bundlers and standalone server
// traces include only explicitly registered packages.
//
// The default PostgreSQL LISTEN/NOTIFY provider (`open-mercato/postgres`,
// `@open-mercato/event-transport-provider-postgres`) is registered and enabled
// by default when OM_BROWSER_EVENT_TRANSPORT is unset or set to `open-mercato/postgres`.
//
// To move live staff and portal SSE fan-out to Core NATS, install
// `@open-mercato/event-transport-provider-nats`, register it below, run `yarn generate`,
// and set OM_BROWSER_EVENT_TRANSPORT=open-mercato/nats plus OM_EVENT_TRANSPORT_NAMESPACE
// across all web, worker, scheduler, and CLI processes.
// Private cross-process coordination (`crossProcessBroadcast`, such as the
// Documents collaboration sidecar) always remains on PostgreSQL.
//
// Run `yarn generate` after editing this file.
export const eventTransportProviders: ReadonlyArray<EventTransportRegistration> = [
  defineEventTransportRegistration({
    packageMetadata: postgresEventTransportMetadata,
    load: () =>
      import('@open-mercato/event-transport-provider-postgres').then(
        ({ eventTransport }) => eventTransport,
      ),
    settings: () => ({}),
  }),
]
