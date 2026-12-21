import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  connect,
  credsAuthenticator,
  nkeyAuthenticator,
  type ConnectionOptions,
  type NatsConnection,
  type Subscription,
} from '@nats-io/transport-node'
import {
  EVENT_TRANSPORT_CONTRACT_VERSION,
  EventTransportError,
  type EventTransportDefinition,
  type EventTransportHealthSnapshot,
  type EventTransportRuntime,
  type EventTransportState,
  type EventTransportSubscriptionHandle,
} from '@open-mercato/events/transport'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import pkg from '../package.json' with { type: 'json' }
import {
  NATS_EVENT_TRANSPORT_ID,
  NATS_EVENT_TRANSPORT_PACKAGE_NAME,
  parseNatsEventTransportSettings,
  type ResolvedNatsEventTransportSettings,
} from './settings'

const logger = createLogger('events').child({ component: 'event-transport-nats' })

const CLOSE_TIMEOUT_MS = 3_000
const RECONNECT_MAX_BACKOFF_MS = 5_000

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export interface NatsConnectorLike {
  connect(opts: ConnectionOptions): Promise<NatsConnection>
}

function buildCombinedSignal(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  if (parent) {
    if (parent.aborted) controller.abort()
    else parent.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function withSignalTimeout<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
  timeoutErrorCode: 'timeout' | 'unavailable' = 'timeout',
): Promise<T> {
  if (signal.aborted) {
    throw new EventTransportError(timeoutErrorCode, undefined, {
      providerId: NATS_EVENT_TRANSPORT_ID,
      packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
    })
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        new EventTransportError(timeoutErrorCode, undefined, {
          providerId: NATS_EVENT_TRANSPORT_ID,
          packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
        }),
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
    operation()
      .then((value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      })
      .catch((error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      })
  })
}

function readOutboundBytes(nc: NatsConnection): number {
  const candidate = nc as unknown as { protocol?: { outbound?: { length?: number } } }
  const length = candidate.protocol?.outbound?.length
  return typeof length === 'number' && Number.isFinite(length) ? length : 0
}

async function buildNatsConnectionOptions(
  settings: ResolvedNatsEventTransportSettings,
  clientName: string,
  signal: AbortSignal,
): Promise<ConnectionOptions> {
  const opts: ConnectionOptions = {
    name: clientName,
    servers: settings.servers,
    timeout: settings.connectTimeoutMs,
    reconnect: true,
    waitOnFirstConnect: false,
    reconnectTimeWait: settings.reconnectTimeWaitMs,
    maxReconnectAttempts: settings.maxReconnectAttempts,
    pingInterval: settings.pingIntervalMs,
    maxPingOut: settings.maxPingOut,
  }

  if (settings.tls.enabled) {
    const tlsOptions: Record<string, unknown> = {
      rejectUnauthorized: settings.tls.rejectUnauthorized,
    }
    try {
      if (settings.tls.caFile) tlsOptions.ca = await readFile(settings.tls.caFile, { signal })
      if (settings.tls.certFile) tlsOptions.cert = await readFile(settings.tls.certFile, { signal })
      if (settings.tls.keyFile) tlsOptions.key = await readFile(settings.tls.keyFile, { signal })
    } catch {
      throw new EventTransportError(
        'invalid_configuration',
        '[internal] Failed to read configured Core NATS TLS certificate files.',
        {
          providerId: NATS_EVENT_TRANSPORT_ID,
          packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
        },
      )
    }
    opts.tls = tlsOptions
  }

  if (settings.token) {
    opts.token = settings.token
  } else if (settings.user && settings.pass) {
    opts.user = settings.user
    opts.pass = settings.pass
  } else if (settings.nkeySeed) {
    opts.authenticator = nkeyAuthenticator(textEncoder.encode(settings.nkeySeed))
  } else if (settings.credsFile) {
    try {
      opts.authenticator = credsAuthenticator(await readFile(settings.credsFile, { signal }))
    } catch {
      throw new EventTransportError(
        'invalid_configuration',
        '[internal] Failed to read configured Core NATS credentials file.',
        {
          providerId: NATS_EVENT_TRANSPORT_ID,
          packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
        },
      )
    }
  }

  return opts
}

type ActiveSubscription = {
  getState: () => EventTransportState
  onConnectionStateChange: (state: EventTransportState, reasonCode?: string) => void
  onReconnected: (nc: NatsConnection) => Promise<void>
  unsubscribe: () => Promise<void>
}

export function createNatsEventTransport(
  rawSettings: unknown,
  env: Record<string, string | undefined> = process.env,
  connector: NatsConnectorLike = { connect },
): EventTransportRuntime {
  const settings = parseNatsEventTransportSettings(rawSettings, env)
  const clientName = `om-browser-events-${settings.namespace}-${randomUUID().slice(0, 8)}`.slice(0, 128)

  let closed = false
  const shutdown = new AbortController()
  let connection: NatsConnection | null = null
  let connectionConnected = false
  let connectPromise: Promise<NatsConnection> | null = null
  let inFlightPendingBytes = 0
  const activeSubscriptions = new Set<ActiveSubscription>()

  function notifyAllSubscriptions(next: EventTransportState, reasonCode?: string): void {
    for (const sub of Array.from(activeSubscriptions)) {
      sub.onConnectionStateChange(next, reasonCode)
    }
  }

  function watchConnectionStatus(nc: NatsConnection): void {
    void (async () => {
      try {
        for await (const status of nc.status()) {
          if (closed || connection !== nc) break
          if (status.type === 'disconnect' || status.type === 'reconnecting' || status.type === 'ldm' || status.type === 'error') {
            connectionConnected = false
            notifyAllSubscriptions('unavailable', 'broker_disconnected')
          } else if (status.type === 'reconnect') {
            const { signal, cleanup } = buildCombinedSignal(shutdown.signal, settings.connectTimeoutMs)
            try {
              await withSignalTimeout(() => nc.flush(), signal)
              if (closed || connection !== nc) break
              connectionConnected = true
              for (const sub of Array.from(activeSubscriptions)) {
                await sub.onReconnected(nc)
              }
            } catch {
              connectionConnected = false
              notifyAllSubscriptions('unavailable', 'broker_reconnect_flush_failed')
            } finally {
              cleanup()
            }
          }
        }
      } catch {
        // Status iterator terminates on close.
      }
    })()

    void nc.closed().then(() => {
      if (connection === nc) {
        connection = null
        connectionConnected = false
        if (!closed) {
          notifyAllSubscriptions('unavailable', 'broker_closed')
        }
      }
    }).catch(() => {
      if (connection === nc) {
        connection = null
        connectionConnected = false
        if (!closed) {
          notifyAllSubscriptions('unavailable', 'broker_closed')
        }
      }
    })
  }

  async function ensureConnection(signal?: AbortSignal): Promise<NatsConnection> {
    if (closed) {
      throw new EventTransportError('unavailable', undefined, {
        providerId: NATS_EVENT_TRANSPORT_ID,
        packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
      })
    }
    if (connection && !connection.isClosed()) {
      return connection
    }
    if (!connectPromise) {
      const deadline = buildCombinedSignal(shutdown.signal, settings.connectTimeoutMs)
      connectPromise = withSignalTimeout(async () => {
        const opts = await buildNatsConnectionOptions(settings, clientName, deadline.signal)
        deadline.signal.throwIfAborted()
        const nc = await connector.connect(opts)
        if (deadline.signal.aborted) {
          await nc.close().catch(() => undefined)
          throw new EventTransportError('unavailable', undefined, {
            providerId: NATS_EVENT_TRANSPORT_ID,
            packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
          })
        }
        connection = nc
        connectionConnected = true
        watchConnectionStatus(nc)
        return nc
      }, deadline.signal).finally(() => {
        deadline.cleanup()
        connectPromise = null
      })
    }
    if (signal) {
      return await withSignalTimeout(() => connectPromise!, signal, 'timeout')
    }
    return await connectPromise
  }

  async function publish(
    serializedEnvelope: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    if (closed) {
      throw new EventTransportError('unavailable', undefined, {
        providerId: NATS_EVENT_TRANSPORT_ID,
        packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
      })
    }

    const encoded = textEncoder.encode(serializedEnvelope)
    const timeoutMs = Math.max(
      250,
      Math.min(options?.timeoutMs ?? settings.publishTimeoutMs, settings.publishTimeoutMs),
    )
    const { signal, cleanup } = buildCombinedSignal(options?.signal, timeoutMs)

    let reservedBytes = 0
    try {
      const nc = await ensureConnection(signal)
      if (!connectionConnected || nc.isClosed() || nc.isDraining()) {
        throw new EventTransportError('unavailable', undefined, {
          providerId: NATS_EVENT_TRANSPORT_ID,
          packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
        })
      }

      const outboundBytes = readOutboundBytes(nc)
      if (outboundBytes + inFlightPendingBytes + encoded.byteLength > settings.maxPendingBytes) {
        throw new EventTransportError(
          'unavailable',
          '[internal] Core NATS outbound buffer cap reached while disconnected or backpressured.',
          {
            providerId: NATS_EVENT_TRANSPORT_ID,
            packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
          },
        )
      }

      reservedBytes = encoded.byteLength
      inFlightPendingBytes += reservedBytes
      nc.publish(settings.subject, encoded)
      // Flush proves the broker processed the published command (accepted local publish);
      // timeout or disconnect leaves outcome ambiguous — fail with sanitized error, no hidden retry.
      await withSignalTimeout(() => nc.flush(), signal, 'timeout')
    } catch (error) {
      if (error instanceof EventTransportError) throw error
      const code = signal.aborted ? 'timeout' : 'publish_failed'
      throw new EventTransportError(code, undefined, {
        providerId: NATS_EVENT_TRANSPORT_ID,
        packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
      })
    } finally {
      inFlightPendingBytes = Math.max(0, inFlightPendingBytes - reservedBytes)
      cleanup()
    }
  }

  async function subscribe(options: {
    onMessage: (serializedEnvelope: string) => void | Promise<void>
    onStateChange: (state: EventTransportState, reasonCode?: string) => void
    signal?: AbortSignal
  }): Promise<EventTransportSubscriptionHandle> {
    if (closed) {
      throw new EventTransportError('unavailable', undefined, {
        providerId: NATS_EVENT_TRANSPORT_ID,
        packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
      })
    }

    const subAbort = new AbortController()
    const subSignal = AbortSignal.any(
      options.signal ? [subAbort.signal, shutdown.signal, options.signal] : [subAbort.signal, shutdown.signal],
    )

    let currentState: EventTransportState = 'unavailable'
    let natsSub: Subscription | null = null
    let subscribedConnection: NatsConnection | null = null
    let retryLoopActive = false

    const setState = (next: EventTransportState, reasonCode?: string) => {
      if (subSignal.aborted) return
      const changed = currentState !== next
      currentState = next
      if (changed || (next === 'unavailable' && reasonCode)) {
        try {
          options.onStateChange(next, reasonCode)
        } catch (error) {
          logger.warn('Core NATS event transport state callback error', {
            providerId: NATS_EVENT_TRANSPORT_ID,
            lane: 'browser',
          })
          reportTelemetryError(new Error('Core NATS event transport state callback error'), {
            module: 'events',
            code: 'events.nats_transport_state_callback_failed',
            attributes: { providerId: NATS_EVENT_TRANSPORT_ID },
          })
          void error
        }
      }
    }

    const detachSubscription = () => {
      const existing = natsSub
      natsSub = null
      subscribedConnection = null
      if (!existing) return
      try {
        existing.unsubscribe()
      } catch {
        // Ignore teardown errors.
      }
    }

    const attachSubscription = async (nc: NatsConnection, opSignal: AbortSignal): Promise<void> => {
      detachSubscription()
      // Explicitly omit queue group so every active web replica receives every broadcast.
      const sub = nc.subscribe(settings.subject)
      natsSub = sub
      subscribedConnection = nc

      try {
        await withSignalTimeout(() => nc.flush(), opSignal, 'timeout')
      } catch (error) {
        detachSubscription()
        throw error
      }

      if (subSignal.aborted) {
        detachSubscription()
        return
      }

      void (async () => {
        try {
          for await (const msg of sub) {
            if (subSignal.aborted || natsSub !== sub) break
            const serialized = textDecoder.decode(msg.data)
            try {
              await Promise.resolve(options.onMessage(serialized))
            } catch {
              const code = 'events.nats_transport_message_handler_failed'
              logger.warn('Core NATS event transport message handler error', {
                providerId: NATS_EVENT_TRANSPORT_ID,
                lane: 'browser',
                code,
              })
              reportTelemetryError(new Error('Core NATS event transport message handler error'), {
                module: 'events',
                code,
              })
            }
          }
        } catch {
          if (!subSignal.aborted && natsSub === sub) {
            setState('unavailable', 'broker_disconnected')
            startReconnectLoop()
          }
        }
      })()
    }

    const startReconnectLoop = () => {
      if (retryLoopActive || subSignal.aborted || closed) return
      retryLoopActive = true
      void (async () => {
        let backoffMs = settings.reconnectTimeWaitMs
        try {
          while (!subSignal.aborted && !closed) {
            await abortableSleep(backoffMs, subSignal)
            if (subSignal.aborted || closed) break
            const { signal: attemptSignal, cleanup } = buildCombinedSignal(subSignal, settings.connectTimeoutMs)
            try {
              const nc = await ensureConnection(attemptSignal)
              if (subSignal.aborted || closed) break
              if (!connectionConnected || nc.isClosed()) {
                throw new Error('connection not ready')
              }
              await attachSubscription(nc, attemptSignal)
              if (!subSignal.aborted && !closed) {
                setState('ready')
                break
              }
            } catch {
              setState('unavailable', 'broker_unavailable')
              backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_BACKOFF_MS)
            } finally {
              cleanup()
            }
          }
        } finally {
          retryLoopActive = false
        }
      })()
    }

    const unsubscribe = async (): Promise<void> => {
      if (subAbort.signal.aborted) return
      subSignal.removeEventListener('abort', unsubscribe)
      subAbort.abort()
      currentState = 'unavailable'
      activeSubscriptions.delete(record)
      detachSubscription()
    }

    const record: ActiveSubscription = {
      getState: () => currentState,
      onConnectionStateChange: (next, reasonCode) => {
        if (next === 'unavailable') {
          setState('unavailable', reasonCode)
          if (!connection || connection.isClosed()) {
            detachSubscription()
            startReconnectLoop()
          }
        }
      },
      onReconnected: async (nc) => {
        if (subSignal.aborted || closed) return
        if (subscribedConnection === nc && natsSub && !natsSub.isClosed()) {
          setState('ready')
          return
        }
        const { signal: rejoinSignal, cleanup } = buildCombinedSignal(subSignal, settings.connectTimeoutMs)
        try {
          await attachSubscription(nc, rejoinSignal)
          if (!subSignal.aborted && !closed) {
            setState('ready')
          }
        } catch {
          setState('unavailable', 'broker_reconnect_failed')
          startReconnectLoop()
        } finally {
          cleanup()
        }
      },
      unsubscribe,
    }
    if (subSignal.aborted) return { state: 'unavailable', unsubscribe }
    activeSubscriptions.add(record)
    subSignal.addEventListener('abort', unsubscribe, { once: true })

    const { signal: initSignal, cleanup: cleanupInit } = buildCombinedSignal(subSignal, settings.connectTimeoutMs)
    try {
      const nc = await ensureConnection(initSignal)
      if (!subSignal.aborted) await attachSubscription(nc, initSignal)
      if (!subSignal.aborted && !closed) {
        currentState = 'ready'
      }
    } catch {
      currentState = 'unavailable'
      if (!subSignal.aborted && !closed) {
        startReconnectLoop()
      }
    } finally {
      cleanupInit()
    }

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
  }): Promise<EventTransportHealthSnapshot> {
    if (closed) {
      return { state: 'unavailable', reasonCode: 'closed' }
    }
    if (options?.signal?.aborted) {
      return { state: 'unavailable', reasonCode: 'aborted' }
    }
    if (activeSubscriptions.size > 0) {
      const anyReady = Array.from(activeSubscriptions).some((sub) => sub.getState() === 'ready')
      return anyReady
        ? { state: 'ready' }
        : { state: 'unavailable', reasonCode: 'subscription_unavailable' }
    }
    const timeoutMs = Math.max(250, Math.min(options?.timeoutMs ?? settings.connectTimeoutMs, 15_000))
    const { signal, cleanup } = buildCombinedSignal(options?.signal, timeoutMs)
    try {
      const nc = await ensureConnection(signal)
      if (!connectionConnected || nc.isClosed() || nc.isDraining()) {
        return { state: 'unavailable', reasonCode: 'broker_disconnected' }
      }
      await withSignalTimeout(() => nc.flush(), signal, 'timeout')
      return { state: 'ready' }
    } catch {
      return { state: 'unavailable', reasonCode: 'broker_unavailable' }
    } finally {
      cleanup()
    }
  }

  let closing: Promise<void> | undefined

  function close(): Promise<void> {
    if (closing) return closing
    closed = true
    connectionConnected = false
    shutdown.abort()
    const subs = Array.from(activeSubscriptions)
    const activeConnection = connection
    connection = null
    closing = Promise.allSettled([
      ...subs.map((sub) => sub.unsubscribe()),
      activeConnection
        ? (async () => {
            const { signal, cleanup } = buildCombinedSignal(undefined, CLOSE_TIMEOUT_MS)
            try {
              await withSignalTimeout(() => activeConnection.close(), signal, 'timeout')
            } catch {
              // Ignore bounded close timeout.
            } finally {
              cleanup()
            }
          })()
        : undefined,
    ]).then(() => undefined)
    return closing
  }

  return {
    id: NATS_EVENT_TRANSPORT_ID,
    namespace: settings.namespace,
    publish,
    subscribe,
    healthcheck,
    close,
  }
}

export const natsEventTransport: EventTransportDefinition = {
  id: NATS_EVENT_TRANSPORT_ID,
  packageName: NATS_EVENT_TRANSPORT_PACKAGE_NAME,
  contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
  packageVersion: pkg.version,
  edition: 'oss',
  createTransport({ settings, env }) {
    return createNatsEventTransport(settings, env)
  },
}

export const eventTransport: EventTransportDefinition = natsEventTransport

export default eventTransport
