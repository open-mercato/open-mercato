import { z } from 'zod'

export const POSTGRES_EVENT_TRANSPORT_ID = 'open-mercato/postgres' as const
export const POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME = '@open-mercato/event-transport-provider-postgres' as const
export const DEFAULT_POSTGRES_BRIDGE_CHANNEL = 'om_event_bridge' as const
export const DEFAULT_POSTGRES_NAMESPACE = 'postgres' as const
export const DEFAULT_PUBLISHER_POOL_MAX = 2
export const DEFAULT_BRIDGE_CONNECTION_TIMEOUT_MS = 5_000
export const DEFAULT_PUBLISHER_POOL_IDLE_TIMEOUT_MS = 30_000
export const DEFAULT_RECONNECT_DELAY_MS = 1_000

const pgIdentifierSchema = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/)
const namespaceSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)

export const postgresEventTransportSettingsSchema = z.strictObject({
  connectionString: z.string().trim().min(1).optional(),
  channel: pgIdentifierSchema.optional(),
  namespace: namespaceSchema.optional(),
  publisherPoolMax: z.number().int().min(1).max(16).optional(),
  connectionTimeoutMillis: z.number().int().min(100).max(60_000).optional(),
  idleTimeoutMillis: z.number().int().min(1_000).max(300_000).optional(),
  reconnectDelayMs: z.number().int().min(50).max(60_000).optional(),
})

export type PostgresEventTransportRawSettings = z.input<typeof postgresEventTransportSettingsSchema>

export interface ResolvedPostgresEventTransportSettings {
  connectionString?: string
  channel: string
  namespace: string
  publisherPoolMax: number
  connectionTimeoutMillis: number
  idleTimeoutMillis: number
  reconnectDelayMs: number
}

export class PostgresEventTransportError extends Error {
  readonly code:
    | 'invalid_configuration'
    | 'unavailable'
    | 'publish_failed'
    | 'timeout'
  readonly providerId = POSTGRES_EVENT_TRANSPORT_ID
  readonly packageName = POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME

  constructor(
    code: 'invalid_configuration' | 'unavailable' | 'publish_failed' | 'timeout',
    message?: string,
    cause?: unknown,
  ) {
    super(
      message ?? `[internal] PostgreSQL event transport error (${code}).`,
      cause !== undefined ? { cause } : undefined,
    )
    this.name = 'EventTransportError'
    this.code = code
  }
}

export function parsePostgresEventTransportSettings(
  rawSettings: unknown,
): ResolvedPostgresEventTransportSettings {
  if (rawSettings !== undefined && (typeof rawSettings !== 'object' || rawSettings === null || Array.isArray(rawSettings))) {
    throw new PostgresEventTransportError(
      'invalid_configuration',
      '[internal] PostgreSQL event transport settings must be an object.',
    )
  }

  const parsed = postgresEventTransportSettingsSchema.safeParse(rawSettings ?? {})
  if (!parsed.success) {
    throw new PostgresEventTransportError(
      'invalid_configuration',
      '[internal] Invalid PostgreSQL event transport settings.',
    )
  }

  return {
    ...(parsed.data.connectionString ? { connectionString: parsed.data.connectionString } : {}),
    channel: parsed.data.channel ?? DEFAULT_POSTGRES_BRIDGE_CHANNEL,
    namespace: parsed.data.namespace ?? DEFAULT_POSTGRES_NAMESPACE,
    publisherPoolMax: parsed.data.publisherPoolMax ?? DEFAULT_PUBLISHER_POOL_MAX,
    connectionTimeoutMillis: parsed.data.connectionTimeoutMillis ?? DEFAULT_BRIDGE_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: parsed.data.idleTimeoutMillis ?? DEFAULT_PUBLISHER_POOL_IDLE_TIMEOUT_MS,
    reconnectDelayMs: parsed.data.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS,
  }
}

export function stripPostgresSslQueryParams(connectionString: string): string {
  try {
    const url = new URL(connectionString)
    for (const key of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslcrl']) {
      url.searchParams.delete(key)
    }
    return url.toString()
  } catch {
    return connectionString
  }
}
