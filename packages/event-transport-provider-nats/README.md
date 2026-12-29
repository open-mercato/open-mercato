# `@open-mercato/event-transport-provider-nats`

Optional first-party Core NATS browser-lane cross-process event transport provider for Open Mercato (`open-mercato/nats`).

## Overview

Moves live staff (`/api/events/stream`) and customer portal (`/api/customer_accounts/portal/events/stream`) SSE fan-out off PostgreSQL `LISTEN/NOTIFY` onto Core NATS without changing event IDs, subscriber contracts, or private coordination (`crossProcessBroadcast`, such as the Documents sidecar, always stays on PostgreSQL).

- Maps one validated deployment namespace to one exact subject (`om.events.browser.<namespace>` by default, zero wildcards).
- Subscribes without a queue group so every active web replica receives every broadcast once.
- Enforces TLS for all non-loopback broker endpoints and rejects inline credentials in server URLs.
- Bounds disconnected outbound buffering and never silently falls back to PostgreSQL when Core NATS is unavailable.
- Signals transport loss so active SSE streams close and return `503` until Core NATS reconnects and flushes its subscription, triggering the built-in browser `EventSource` backoff + reconnect refetch path.

## Installation & Registration

1. Install the package in your app:

```bash
yarn add @open-mercato/event-transport-provider-nats
```

2. Register it in `src/providers/event-transport.ts` alongside the default PostgreSQL provider:

```ts
import { defineEventTransportRegistration } from '@open-mercato/events/transport'
import postgresEventTransportMetadata from '@open-mercato/event-transport-provider-postgres/package.json' with { type: 'json' }
import natsEventTransportMetadata from '@open-mercato/event-transport-provider-nats/package.json' with { type: 'json' }
import { resolveNatsEventTransportSettingsFromEnv } from '@open-mercato/event-transport-provider-nats'

export const eventTransportProviders = [
  defineEventTransportRegistration({
    packageMetadata: postgresEventTransportMetadata,
    load: () =>
      import('@open-mercato/event-transport-provider-postgres').then(
        ({ eventTransport }) => eventTransport,
      ),
    settings: () => ({}),
  }),
  defineEventTransportRegistration({
    packageMetadata: natsEventTransportMetadata,
    load: () =>
      import('@open-mercato/event-transport-provider-nats').then(
        ({ eventTransport }) => eventTransport,
      ),
    settings: () => resolveNatsEventTransportSettingsFromEnv(),
  }),
]
```

3. Run `yarn generate`, rebuild, and deploy the updated code to **all** web, worker, scheduler, and CLI processes before switching `OM_BROWSER_EVENT_TRANSPORT=open-mercato/nats`.

See [`RUNBOOK.md`](./RUNBOOK.md) for least-privilege NATS ACLs, TLS setup, cutover, and rollback steps.
