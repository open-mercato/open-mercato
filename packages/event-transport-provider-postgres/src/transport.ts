import { Client, Pool } from 'pg'
import { instrumentDatabasePool } from '@open-mercato/shared/lib/db/pool-instrumentation'
import { configureDatabaseTransport, type DatabasePoolLifecycle } from '@open-mercato/shared/lib/db/runtime'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { getSslConfig } from '@open-mercato/shared/lib/db/ssl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import pkg from '../package.json' with { type: 'json' }
import {
  POSTGRES_EVENT_TRANSPORT_ID,
  POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME,
  PostgresEventTransportError,
  parsePostgresEventTransportSettings,
  stripPostgresSslQueryParams,
  type PostgresEventTransportRawSettings,
} from './settings'

export type PostgresEventTransportState = 'ready' | 'unavailable'

export interface PostgresEventTransportSubscriptionHandle {
  readonly state: PostgresEventTransportState
  unsubscribe(): Promise<void>
}

export interface PostgresEventTransportHealthSnapshot {
  state: PostgresEventTransportState
  reasonCode?: string
}

export interface PostgresEventTransportRuntime {
  readonly id: string
  readonly namespace: string
  publish(
    serializedEnvelope: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void>
  subscribe(options: {
    onMessage: (serializedEnvelope: string) => void | Promise<void>
    onStateChange: (state: PostgresEventTransportState, reasonCode?: string) => void
    signal?: AbortSignal
  }): Promise<PostgresEventTransportSubscriptionHandle>
  healthcheck(options?: {
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<PostgresEventTransportHealthSnapshot>
  close(): Promise<void>
}

export interface PostgresEventTransportDefinition {
  readonly id: typeof POSTGRES_EVENT_TRANSPORT_ID
  readonly packageName: typeof POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME
  readonly contractVersion: 1
  readonly packageVersion: string
  readonly edition: 'oss'
  createTransport(options: {
    settings?: unknown
    env?: Record<string, string | undefined>
    signal?: AbortSignal
  }): PostgresEventTransportRuntime
}

type PgNotificationMessage = {
  channel: string
  payload?: string
}

type ErrorEventEmitter = {
  on?: (event: string, listener: (arg: unknown) => void) => unknown
}

const logger = createLogger('events')

function attachPublisherPoolErrorHandlers(pool: InstanceType<typeof Pool>): void {
  const emitter = pool as unknown as ErrorEventEmitter
  if (typeof emitter.on !== 'function') return
  emitter.on('error', (err: unknown) => {
    logger.warn('Idle cross-process event publisher pool client error', { err })
  })
  emitter.on('connect', (client: unknown) => {
    const clientEmitter = client as ErrorEventEmitter | undefined
    if (typeof clientEmitter?.on === 'function') {
      clientEmitter.on('error', (err: unknown) => {
        logger.warn('Cross-process event publisher client error', { err })
      })
    }
  })
}

type ActiveSubscription = {
  getState: () => PostgresEventTransportState
  unsubscribe: () => Promise<void>
}

export function createPostgresEventTransport(
  rawSettings?: PostgresEventTransportRawSettings | unknown,
  env?: Record<string, string | undefined>,
): PostgresEventTransportRuntime {
  const settings = parsePostgresEventTransportSettings(rawSettings)

  let closed = false
  let publisherPool: InstanceType<typeof Pool> | null | undefined = undefined
  let publisherLifecycle: DatabasePoolLifecycle | undefined = undefined
  let publisherInstrumentationDispose: (() => void) | undefined = undefined
  const activeSubscriptions = new Set<ActiveSubscription>()

  function resolveConnectionString(): string | null {
    const configured = settings.connectionString?.trim()
    if (configured) return stripPostgresSslQueryParams(configured)
    const sourceEnv = env ?? process.env
    const fromEnv = sourceEnv.DATABASE_URL?.trim()
    if (!fromEnv) return null
    return stripPostgresSslQueryParams(fromEnv)
  }

  function getPublisherPool(): InstanceType<typeof Pool> | null {
    if (publisherPool !== undefined) return publisherPool
    const connectionString = resolveConnectionString()
    if (!connectionString) {
      publisherPool = null
      return null
    }
    const ssl = getSslConfig()
    const pool = new Pool({
      connectionString,
      max: settings.publisherPoolMax,
      connectionTimeoutMillis: settings.connectionTimeoutMillis,
      idleTimeoutMillis: settings.idleTimeoutMillis,
      ...(ssl ? { ssl } : {}),
      ...getPgSessionConfig(env ?? process.env),
    })
    attachPublisherPoolErrorHandlers(pool)
    const disposeInstrumentation = instrumentDatabasePool(pool, 'events.publisher')
    try {
      publisherLifecycle = configureDatabaseTransport(pool, {
        id: 'events.publisher',
        kind: 'pool',
        mode: 'publish',
        channel: settings.channel,
      })
      publisherInstrumentationDispose = disposeInstrumentation
      publisherPool = pool
      return pool
    } catch (error) {
      disposeInstrumentation()
      void pool.end().catch(() => undefined)
      throw error
    }
  }

  async function publish(
    serializedEnvelope: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    if (closed) {
      throw new PostgresEventTransportError('unavailable', '[internal] PostgreSQL event transport is closed.')
    }
    if (options?.signal?.aborted) {
      throw new PostgresEventTransportError('timeout', '[internal] PostgreSQL event transport publish aborted.')
    }
    const pool = getPublisherPool()
    if (!pool) return

    const publishWork = (async () => {
      await publisherLifecycle?.ready()
      await pool.query('SELECT pg_notify($1, $2)', [settings.channel, serializedEnvelope])
    })()

    const timeoutMs = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : undefined
    const signal = options?.signal
    if (timeoutMs === undefined && !signal) {
      await publishWork
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const racers: Array<Promise<void>> = [publishWork]

    if (timeoutMs !== undefined) {
      racers.push(new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new PostgresEventTransportError('timeout', '[internal] PostgreSQL event transport publish timed out.'))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }))
    }

    if (signal) {
      racers.push(new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(new PostgresEventTransportError('timeout', '[internal] PostgreSQL event transport publish aborted.'))
          return
        }
        onAbort = () => {
          reject(new PostgresEventTransportError('timeout', '[internal] PostgreSQL event transport publish aborted.'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }))
    }

    publishWork.catch(() => undefined)

    try {
      await Promise.race(racers)
    } finally {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  async function subscribe(options: {
    onMessage: (serializedEnvelope: string) => void | Promise<void>
    onStateChange: (state: PostgresEventTransportState, reasonCode?: string) => void
    signal?: AbortSignal
  }): Promise<PostgresEventTransportSubscriptionHandle> {
    if (closed) {
      throw new PostgresEventTransportError('unavailable', '[internal] PostgreSQL event transport is closed.')
    }

    let unsubscribed = false
    let currentState: PostgresEventTransportState = 'unavailable'
    let listenerClient: InstanceType<typeof Client> | null = null
    let listenerLifecycle: DatabasePoolLifecycle | undefined = undefined
    let connectPromise: Promise<void> | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null

    const setState = (next: PostgresEventTransportState, reasonCode?: string) => {
      if (unsubscribed) return
      const changed = currentState !== next
      currentState = next
      if (changed) {
        try {
          options.onStateChange(next, reasonCode)
        } catch (error) {
          logger.warn('PostgreSQL event transport state callback error', { err: error })
          reportTelemetryError(new Error('PostgreSQL event transport state callback error'), {
            module: 'events',
            code: 'events.postgres_transport_state_callback_failed',
          })
        }
      }
    }

    const clearReconnectTimer = () => {
      if (!reconnectTimer) return
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }

    const closeListenerClient = async () => {
      if (!listenerClient) return
      const client = listenerClient
      const lifecycle = listenerLifecycle
      listenerClient = null
      listenerLifecycle = undefined
      try {
        client.removeAllListeners('notification')
        client.removeAllListeners('error')
        client.removeAllListeners('end')
        await client.end()
      } catch {
        // Ignore shutdown errors.
      } finally {
        lifecycle?.dispose()
      }
    }

    const scheduleReconnect = () => {
      if (reconnectTimer || unsubscribed || closed) return
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        void connectListener()
      }, settings.reconnectDelayMs)
      if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref()
    }

    const connectListener = async (): Promise<void> => {
      if (unsubscribed || closed || listenerClient || connectPromise) return
      const connectionString = resolveConnectionString()
      if (!connectionString) return

      connectPromise = (async () => {
        const ssl = getSslConfig()
        const client = new Client({
          connectionString,
          connectionTimeoutMillis: settings.connectionTimeoutMillis,
          ...(ssl ? { ssl } : {}),
          ...getPgSessionConfig(env ?? process.env),
        })

        client.on('notification', (message: PgNotificationMessage) => {
          if (unsubscribed || message.channel !== settings.channel || !message.payload) return
          void Promise.resolve(options.onMessage(message.payload)).catch((error: unknown) => {
            logger.warn('PostgreSQL event transport message handler error', { err: error })
            reportTelemetryError(new Error('PostgreSQL event transport message handler error'), {
              module: 'events',
              code: 'events.postgres_transport_message_handler_failed',
            })
          })
        })

        const handleDisconnect = () => {
          if (unsubscribed || closed) return
          setState('unavailable', 'postgres_disconnected')
          if (listenerClient === client) {
            void closeListenerClient().finally(scheduleReconnect)
          } else {
            scheduleReconnect()
          }
        }

        client.on('error', handleDisconnect)
        client.on('end', handleDisconnect)

        const lifecycle = configureDatabaseTransport(client, {
          id: 'events.listener',
          kind: 'client',
          mode: 'listen',
          channel: settings.channel,
        })
        try {
          await client.connect()
          await lifecycle.ready()
          await client.query(`LISTEN "${settings.channel}"`)
          if (unsubscribed || closed) {
            await client.end().catch(() => undefined)
            lifecycle.dispose()
            return
          }
          listenerClient = client
          listenerLifecycle = lifecycle
          setState('ready')
        } catch (error) {
          await client.end().catch(() => undefined)
          lifecycle.dispose()
          throw error
        }
      })()
        .catch((error) => {
          if (unsubscribed || closed) return
          logger.warn('Cross-process event bridge listener failed', { err: error })
          setState('unavailable', 'postgres_connect_failed')
          scheduleReconnect()
        })
        .finally(() => {
          connectPromise = null
        })

      await connectPromise
    }

    const onExternalAbort = () => {
      void unsubscribe()
    }
    if (options.signal) {
      if (options.signal.aborted) {
        return {
          get state() {
            return 'unavailable' as const
          },
          unsubscribe: async () => undefined,
        }
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    const unsubscribe = async (): Promise<void> => {
      if (unsubscribed) return
      unsubscribed = true
      currentState = 'unavailable'
      options.signal?.removeEventListener('abort', onExternalAbort)
      clearReconnectTimer()
      activeSubscriptions.delete(record)
      const inFlightConnect = connectPromise
      if (inFlightConnect) {
        await inFlightConnect.catch(() => undefined)
      }
      await closeListenerClient()
    }

    const record: ActiveSubscription = {
      getState: () => currentState,
      unsubscribe,
    }
    activeSubscriptions.add(record)

    await connectListener()

    return {
      get state() {
        return currentState
      },
      unsubscribe,
    }
  }

  async function healthcheck(options?: {
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<PostgresEventTransportHealthSnapshot> {
    if (closed) {
      return { state: 'unavailable', reasonCode: 'closed' }
    }
    if (options?.signal?.aborted) {
      return { state: 'unavailable', reasonCode: 'aborted' }
    }
    if (!resolveConnectionString()) {
      return { state: 'unavailable', reasonCode: 'missing_database_url' }
    }
    if (activeSubscriptions.size > 0) {
      const anyReady = Array.from(activeSubscriptions).some((sub) => sub.getState() === 'ready')
      if (!anyReady) {
        return { state: 'unavailable', reasonCode: 'subscription_unavailable' }
      }
      return { state: 'ready' }
    }
    const timeoutMs = Math.max(100, Math.min(options?.timeoutMs ?? settings.connectionTimeoutMillis, 15_000))
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const pool = getPublisherPool()
      if (!pool) return { state: 'unavailable', reasonCode: 'missing_database_url' }
      await Promise.race([
        (async () => {
          await publisherLifecycle?.ready()
          await pool.query('SELECT 1')
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new PostgresEventTransportError('timeout')), timeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
      return { state: 'ready' }
    } catch {
      return { state: 'unavailable', reasonCode: 'postgres_unavailable' }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  let closing: Promise<void> | undefined

  function close(): Promise<void> {
    if (closing) return closing
    closed = true
    const subscriptions = Array.from(activeSubscriptions)
    const pool = publisherPool
    const lifecycle = publisherLifecycle
    const disposeInstrumentation = publisherInstrumentationDispose
    publisherPool = undefined
    publisherLifecycle = undefined
    publisherInstrumentationDispose = undefined
    closing = Promise.allSettled([
      ...subscriptions.map((subscription) => subscription.unsubscribe()),
      pool ? pool.end() : undefined,
    ])
      .then(() => {
        try {
          lifecycle?.dispose()
        } catch {
          // Ignore lifecycle dispose errors on shutdown.
        }
        try {
          disposeInstrumentation?.()
        } catch {
          // Ignore instrumentation dispose errors on shutdown.
        }
      })
    return closing
  }

  return {
    id: POSTGRES_EVENT_TRANSPORT_ID,
    namespace: settings.namespace,
    publish,
    subscribe,
    healthcheck,
    close,
  }
}

export const postgresEventTransport: PostgresEventTransportDefinition = {
  id: POSTGRES_EVENT_TRANSPORT_ID,
  packageName: POSTGRES_EVENT_TRANSPORT_PACKAGE_NAME,
  contractVersion: 1,
  packageVersion: pkg.version,
  edition: 'oss',
  createTransport({ settings, env }) {
    return createPostgresEventTransport(settings, env)
  },
}

export const eventTransport: PostgresEventTransportDefinition = postgresEventTransport

export default eventTransport
