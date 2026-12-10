import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { getSslConfig } from '@open-mercato/shared/lib/db/ssl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isPrivateCrossProcessBroadcastEvent } from '@open-mercato/shared/modules/events'
import type { EmitOptions, EventPayload } from './types'

const BRIDGE_CHANNEL = 'om_event_bridge'
const MAX_MESSAGE_BYTES = 7_000
const RECONNECT_DELAY_MS = 1_000
const PUBLISHER_POOL_MAX = 2
const BRIDGE_CONNECTION_TIMEOUT_MS = 5_000
const PUBLISHER_POOL_IDLE_TIMEOUT_MS = 30_000
const TRUNCATED_ENTITY_REF_KEYS = ['id', 'entityId', 'entityType'] as const
const TRUNCATED_AUDIENCE_SCALAR_KEYS = ['tenantId', 'organizationId', 'recipientUserId', 'recipientRoleId'] as const
const TRUNCATED_AUDIENCE_LIST_KEYS = ['organizationIds', 'recipientUserIds', 'recipientRoleIds'] as const
const CROSS_PROCESS_EVENT_INSTANCE_ID_KEY = '__openMercatoCrossProcessEventInstanceId__'
const CROSS_PROCESS_BRIDGE_STATE_KEY = Symbol.for('@open-mercato/events.bridgeState')

const logger = createLogger('events')

/**
 * PIDs can collide across containers, so self-echo suppression must not rely
 * on originPid alone. Every publisher stamps envelopes with this random
 * per-process instance id; consumers prefer it and fall back to originPid
 * only for envelopes published by older processes during a rolling deploy.
 */
function getCrossProcessEventInstanceId(): string {
  const globalScope = globalThis as Record<string, unknown>
  const existing = globalScope[CROSS_PROCESS_EVENT_INSTANCE_ID_KEY]
  if (typeof existing === 'string' && existing.length > 0) return existing
  const created = randomUUID()
  globalScope[CROSS_PROCESS_EVENT_INSTANCE_ID_KEY] = created
  return created
}

export const CROSS_PROCESS_EVENT_INSTANCE_ID = getCrossProcessEventInstanceId()

type BridgeEnvelope = {
  event: string
  payload: EventPayload
  options?: EmitOptions
  originPid: number
  originInstanceId?: string
}

type CrossProcessEventListener = (envelope: BridgeEnvelope) => void | Promise<void>
type PgNotificationMessage = {
  channel: string
  payload?: string
}

<<<<<<< HEAD
let publisherPool: InstanceType<typeof Pool> | null | undefined
let listenerClient: InstanceType<typeof Client> | null = null
let listenerConnectPromise: Promise<void> | null = null
let listenerReconnectTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<CrossProcessEventListener>()
=======
type BridgeState = {
  publisherPool: InstanceType<typeof Pool> | null | undefined
  publisherLifecycle: DatabasePoolLifecycle | undefined
  listenerLifecycle: DatabasePoolLifecycle | undefined
  listenerClient: InstanceType<typeof Client> | null
  listenerConnectPromise: Promise<void> | null
  listenerReconnectTimer: ReturnType<typeof setTimeout> | null
  listeners: Set<CrossProcessEventListener>
}

function getBridgeState(): BridgeState {
  const globalStore = globalThis as unknown as Record<symbol, Partial<BridgeState> | undefined>
  const existing = globalStore[CROSS_PROCESS_BRIDGE_STATE_KEY]
  if (existing && typeof existing === 'object') {
    if (!(existing.listeners instanceof Set)) {
      existing.listeners = new Set()
    }
    if (existing.listenerClient === undefined) existing.listenerClient = null
    if (existing.listenerConnectPromise === undefined) existing.listenerConnectPromise = null
    if (existing.listenerReconnectTimer === undefined) existing.listenerReconnectTimer = null
    return existing as BridgeState
  }
  const created: BridgeState = {
    publisherPool: undefined,
    publisherLifecycle: undefined,
    listenerLifecycle: undefined,
    listenerClient: null,
    listenerConnectPromise: null,
    listenerReconnectTimer: null,
    listeners: new Set(),
  }
  globalStore[CROSS_PROCESS_BRIDGE_STATE_KEY] = created
  return created
}
>>>>>>> 880d816b84 (fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (#12194) (#12197))

function getDatabaseUrl(): string | null {
  const value = process.env.DATABASE_URL?.trim()
  return value && value.length > 0 ? value : null
}

function getPgBridgeConnectionString(): string | null {
  const connectionString = getDatabaseUrl()
  if (!connectionString) return null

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

type ErrorEventEmitter = {
  on?: (event: string, listener: (arg: unknown) => void) => unknown
}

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

function getPublisherPool(): InstanceType<typeof Pool> | null {
  const state = getBridgeState()
  if (state.publisherPool !== undefined) return state.publisherPool
  const connectionString = getPgBridgeConnectionString()
  if (!connectionString) {
    state.publisherPool = null
    return null
  }
  const ssl = getSslConfig()
  publisherPool = new Pool({
    connectionString,
    max: PUBLISHER_POOL_MAX,
    connectionTimeoutMillis: BRIDGE_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: PUBLISHER_POOL_IDLE_TIMEOUT_MS,
    ...(ssl ? { ssl } : {}),
  })
<<<<<<< HEAD
  return publisherPool
=======
  attachPublisherPoolErrorHandlers(pool)
  try {
    state.publisherLifecycle = configureDatabaseTransport(pool, { id: 'events.publisher', kind: 'pool', mode: 'publish', channel: BRIDGE_CHANNEL })
    state.publisherPool = pool
    return pool
  } catch (error) {
    void pool.end().catch(() => undefined)
    throw error
  }
>>>>>>> 880d816b84 (fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (#12194) (#12197))
}

async function dispatchEnvelope(envelope: BridgeEnvelope): Promise<void> {
  for (const listener of listeners) {
    try {
      await Promise.resolve(listener(envelope))
    } catch (error) {
      logger.error('Cross-process listener error', { event: envelope.event, err: error })
    }
  }
<<<<<<< HEAD
=======
  return hasEntry ? carrier : undefined
}

async function dispatchScopedEnvelope(envelope: BridgeEnvelope): Promise<void> {
  const deliver = async (): Promise<void> => {
    for (const listener of getBridgeState().listeners) {
      try {
        await Promise.resolve(listener(envelope))
      } catch (error) {
        logger.error('Cross-process listener error', { event: envelope.event, err: error })
      }
    }
  }

  const runtime = getTelemetryRuntime()
  if (!runtime) return deliver()
  return runtime.continueTrace(
    readTraceCarrier(envelope._trace),
    `events.bridge.${envelope.event}`,
    deliver,
    { kind: 'consumer' },
  )
>>>>>>> 880d816b84 (fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (#12194) (#12197))
}

function clearReconnectTimer(): void {
  const state = getBridgeState()
  if (!state.listenerReconnectTimer) return
  clearTimeout(state.listenerReconnectTimer)
  state.listenerReconnectTimer = null
}

async function closeListenerClient(): Promise<void> {
<<<<<<< HEAD
  if (!listenerClient) return
  const client = listenerClient
  listenerClient = null
=======
  const state = getBridgeState()
  if (!state.listenerClient) return
  const client = state.listenerClient
  const lifecycle = state.listenerLifecycle
  state.listenerClient = null
  state.listenerLifecycle = undefined
>>>>>>> 880d816b84 (fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (#12194) (#12197))
  try {
    client.removeAllListeners('notification')
    client.removeAllListeners('error')
    client.removeAllListeners('end')
    await client.end()
  } catch {
    // Ignore shutdown errors.
  }
}

function scheduleReconnect(): void {
  const state = getBridgeState()
  if (state.listenerReconnectTimer || state.listeners.size === 0) return
  state.listenerReconnectTimer = setTimeout(() => {
    getBridgeState().listenerReconnectTimer = null
    void ensureCrossProcessListener()
  }, RECONNECT_DELAY_MS)
}

async function ensureCrossProcessListener(): Promise<void> {
  const state = getBridgeState()
  if (state.listenerClient || state.listenerConnectPromise || state.listeners.size === 0) return
  const connectionString = getPgBridgeConnectionString()
  if (!connectionString) return

  state.listenerConnectPromise = (async () => {
    const ssl = getSslConfig()
    const client = new Client({
      connectionString,
      connectionTimeoutMillis: BRIDGE_CONNECTION_TIMEOUT_MS,
      ...(ssl ? { ssl } : {}),
    })

    client.on('notification', (message: PgNotificationMessage) => {
      if (message.channel !== BRIDGE_CHANNEL || !message.payload) return
      try {
        const parsed = JSON.parse(message.payload) as BridgeEnvelope
        if (!parsed || typeof parsed.event !== 'string') return
        void dispatchEnvelope(parsed)
      } catch (error) {
        logger.warn('Failed to parse cross-process bridge payload', { err: error })
      }
    })

    const handleDisconnect = () => {
<<<<<<< HEAD
      if (listenerClient === client) {
        listenerClient = null
      }
      scheduleReconnect()
=======
      if (getBridgeState().listenerClient === client) void closeListenerClient().finally(scheduleReconnect)
      else scheduleReconnect()
>>>>>>> 880d816b84 (fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (#12194) (#12197))
    }

    client.on('error', handleDisconnect)
    client.on('end', handleDisconnect)

<<<<<<< HEAD
    await client.connect()
    await client.query(`LISTEN ${BRIDGE_CHANNEL}`)
    listenerClient = client
=======
    const lifecycle = configureDatabaseTransport(client, { id: 'events.listener', kind: 'client', mode: 'listen', channel: BRIDGE_CHANNEL })
    try {
      await client.connect()
      await lifecycle.ready()
      await client.query(`LISTEN ${BRIDGE_CHANNEL}`)
      const currentState = getBridgeState()
      currentState.listenerClient = client
      currentState.listenerLifecycle = lifecycle
    } catch (error) {
      await client.end().catch(() => undefined)
      lifecycle.dispose()
      throw error
    }
>>>>>>> 880d816b84 (fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (#12194) (#12197))
  })()
    .catch((error) => {
      logger.warn('Cross-process event bridge listener failed', { err: error })
      scheduleReconnect()
    })
    .finally(() => {
      getBridgeState().listenerConnectPromise = null
    })

  await state.listenerConnectPromise
}

export async function publishCrossProcessEvent(
  event: string,
  payload: EventPayload,
  options?: EmitOptions,
): Promise<void> {
  const pool = getPublisherPool()
  if (!pool) return

  const bridgeOptions = options
    && Object.prototype.hasOwnProperty.call(options, 'tenantId')
    && options.tenantId === undefined
    ? { ...options, tenantId: null }
    : options

  const envelope: BridgeEnvelope = {
    event,
    payload,
    options: bridgeOptions,
    originPid: process.pid,
    originInstanceId: CROSS_PROCESS_EVENT_INSTANCE_ID,
  }

  const serialized = serializeWithinLimit(envelope)
  if (!serialized) {
    logger.warn('Cross-process event dropped: payload exceeds size limit', { event, maxBytes: MAX_MESSAGE_BYTES })
    return
  }

<<<<<<< HEAD
=======
  await getBridgeState().publisherLifecycle?.ready()
>>>>>>> 880d816b84 (fix(db): hoist ormStates and event bridge pools to globalThis and bound secondary pools (#12194) (#12197))
  await pool.query('SELECT pg_notify($1, $2)', [BRIDGE_CHANNEL, serialized])
}

function fitsMessageLimit(serialized: string): boolean {
  return Buffer.byteLength(serialized, 'utf8') <= MAX_MESSAGE_BYTES
}

/** Oversize browser-facing envelopes degrade to a scoped entity ref; private coordination is never reshaped, only dropped. */
function serializeWithinLimit(envelope: BridgeEnvelope): string | null {
  const serialized = JSON.stringify(envelope)
  if (fitsMessageLimit(serialized)) return serialized
  if (isPrivateCrossProcessBroadcastEvent(envelope.event)) return null
  const truncated = JSON.stringify({ ...envelope, payload: buildTruncatedPayload(envelope.payload) })
  if (!fitsMessageLimit(truncated)) return null
  logger.warn('Cross-process event truncated: payload exceeds size limit', {
    event: envelope.event,
    maxBytes: MAX_MESSAGE_BYTES,
  })
  return truncated
}

function buildTruncatedPayload(payload: EventPayload): EventPayload {
  const source = (payload ?? {}) as Record<string, unknown>
  const truncated: Record<string, unknown> = { truncated: true }
  for (const key of [...TRUNCATED_ENTITY_REF_KEYS, ...TRUNCATED_AUDIENCE_SCALAR_KEYS]) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) truncated[key] = value.trim()
  }
  for (const key of TRUNCATED_AUDIENCE_LIST_KEYS) {
    const value = source[key]
    if (!Array.isArray(value)) continue
    const scopes = value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    if (scopes.length > 0) truncated[key] = scopes
  }
  return truncated
}

export function registerCrossProcessEventListener(listener: CrossProcessEventListener): () => void {
  const state = getBridgeState()
  state.listeners.add(listener)
  void ensureCrossProcessListener()

  return () => {
    const currentState = getBridgeState()
    currentState.listeners.delete(listener)
    if (currentState.listeners.size === 0) {
      clearReconnectTimer()
      void closeListenerClient()
    }
  }
}
