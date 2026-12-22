# `@open-mercato/event-transport-provider-postgres`

Default PostgreSQL `LISTEN/NOTIFY` cross-process event transport provider for Open Mercato (`open-mercato/postgres`).

## Overview

This package owns the PostgreSQL connection pool (`pg_notify`) and dedicated `LISTEN` client for Open Mercato's cross-process event bridge (`om_event_bridge`). It is installed and registered by default in `src/providers/event-transport.ts` for both the monorepo app and the `create-mercato-app` starter template.

- **Browser fan-out (`clientBroadcast` / `portalBroadcast`)**: active by default when `OM_BROWSER_EVENT_TRANSPORT` is unset or set to `open-mercato/postgres`.
- **Private cross-process coordination (`crossProcessBroadcast`)**: always served through PostgreSQL, including when an alternate browser transport (such as `@open-mercato/event-transport-provider-nats` or `@open-mercato/enterprise-event-transport-kafka`) is selected.

## Registration (`src/providers/event-transport.ts`)

```ts
import { defineEventTransportRegistration } from '@open-mercato/events/transport'
import postgresEventTransportMetadata from '@open-mercato/event-transport-provider-postgres/package.json' with { type: 'json' }

export const eventTransportProviders = [
  defineEventTransportRegistration({
    packageMetadata: postgresEventTransportMetadata,
    load: () =>
      import('@open-mercato/event-transport-provider-postgres').then(
        ({ eventTransport }) => eventTransport,
      ),
    settings: () => ({}),
  }),
]
```

## Settings

All settings are optional and validated strictly before creating connections:

| Setting | Default | Description |
| --- | --- | --- |
| `connectionString` | `process.env.DATABASE_URL` | PostgreSQL connection URL (SSL query parameters are normalized via `@open-mercato/shared/lib/db/ssl`). |
| `channel` | `om_event_bridge` | PostgreSQL `LISTEN/NOTIFY` channel identifier (`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`). |
| `namespace` | `postgres` | Sanitized transport namespace identifier. |
| `publisherPoolMax` | `2` | Bounded publisher connection pool size (`1..16`). |
| `connectionTimeoutMillis` | `5000` | Connection acquisition timeout in milliseconds. |
| `idleTimeoutMillis` | `30000` | Idle publisher client release timeout in milliseconds. |
| `reconnectDelayMs` | `1000` | Delay before reconnecting a dropped `LISTEN` client. |
