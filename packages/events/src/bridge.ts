import { z } from 'zod'
import { instrumentDatabasePool } from '@open-mercato/shared/lib/db/pool-instrumentation'
import { configureDatabaseTransport, isDatabaseRuntimeEnabled, resolveCurrentDatabaseExecutionContext, runWithFreshDatabaseExecutionContext, type DatabasePoolLifecycle } from '@open-mercato/shared/lib/db/runtime'
import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { getSslConfig } from '@open-mercato/shared/lib/db/ssl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { captureTelemetryTrace, getTelemetryRuntime, reportTelemetryError, type TelemetryTraceCarrier } from '@open-mercato/shared/lib/telemetry/runtime'
import { getDeclaredEvent, isPrivateCrossProcessBroadcastEvent } from '@open-mercato/shared/modules/events'
import { projectClientEventPayload } from './client-event-payload'
import {
  clearBrowserEventTransportSubscriptionState,
  ensureEventTransportsInitialized,
  getActiveBrowserEventTransport,
  getBrowserEventTransportDiagnostics,
  getBrowserEventTransportState,
  isExplicitBrowserEventTransportSelected,
  registerEventTransportBeforeCloseHook,
  reportBrowserEventTransportSubscriptionState,
} from './transport/runtime'
import {
  isEventTransportError,
  type EventTransportSubscriptionHandle,
} from './transport/types'
import type { EmitOptions, EventPayload } from './types'

const BRIDGE_CHANNEL = 'om_event_bridge'
const MAX_MESSAGE_BYTES = 7_000
<<<<<<< HEAD
const RECONNECT_DELAY_MS = 1_000
const BROWSER_TRANSPORT_RETRY_DELAY_MS = 2_000
const PUBLISHER_POOL_MAX = 2
=======
const TRANSPORT_RETRY_BASE_DELAY_MS = 2_000
const TRANSPORT_RETRY_MAX_DELAY_MS = 60_000
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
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

export type CrossProcessBridgeLane = 'browser' | 'private' | 'all'

export type CrossProcessListenerOptions = {
  lane?: CrossProcessBridgeLane
}

type BridgeEnvelope = {
  event: string
  payload: EventPayload
  options?: EmitOptions
  originPid: number
  originInstanceId?: string
  _trace?: TelemetryTraceCarrier
}

type CrossProcessEventListener = (envelope: BridgeEnvelope) => void | Promise<void>
type PgNotificationMessage = {
  channel: string
  payload?: string
}

type BridgeEventClass = 'browser' | 'private' | 'unknown'
type EnvelopeSource = 'postgres' | 'browser-transport'

type BridgeState = {
<<<<<<< HEAD
  publisherPool: InstanceType<typeof Pool> | null | undefined
  publisherLifecycle: DatabasePoolLifecycle | undefined
  publisherInstrumentationDispose: (() => void) | undefined
  listenerLifecycle: DatabasePoolLifecycle | undefined
  listenerClient: InstanceType<typeof Client> | null
  listenerConnectPromise: Promise<void> | null
  listenerReconnectTimer: ReturnType<typeof setTimeout> | null
=======
  postgresSubscription: EventTransportSubscriptionHandle | null
  postgresSubscribePromise: Promise<void> | null
  postgresSubscribeRetryTimer: ReturnType<typeof setTimeout> | null
  postgresSubscribeRetryAttempt: number
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  listeners: Map<CrossProcessEventListener, CrossProcessBridgeLane>
  browserSubscription: EventTransportSubscriptionHandle | null
  browserSubscribePromise: Promise<void> | null
  browserSubscribeRetryTimer: ReturnType<typeof setTimeout> | null
  browserSubscribeRetryAttempt: number
  beforeCloseHookRegistered: boolean
}

function getBridgeState(): BridgeState {
  const globalStore = globalThis as unknown as Record<symbol, Partial<BridgeState> | undefined>
  const existing = globalStore[CROSS_PROCESS_BRIDGE_STATE_KEY]
  if (existing && typeof existing === 'object') {
    if (!(existing.listeners instanceof Map)) {
      const migrated = new Map<CrossProcessEventListener, CrossProcessBridgeLane>()
      const legacyListeners = existing.listeners as unknown
      if (legacyListeners instanceof Set) {
        for (const fn of legacyListeners as Set<CrossProcessEventListener>) {
          migrated.set(fn, 'all')
        }
      }
      existing.listeners = migrated
    }
<<<<<<< HEAD
    if (existing.listenerClient === undefined) existing.listenerClient = null
    if (existing.listenerConnectPromise === undefined) existing.listenerConnectPromise = null
    if (existing.listenerReconnectTimer === undefined) existing.listenerReconnectTimer = null
=======
    if (existing.postgresSubscription === undefined) existing.postgresSubscription = null
    if (existing.postgresSubscribePromise === undefined) existing.postgresSubscribePromise = null
    if (existing.postgresSubscribeRetryTimer === undefined) existing.postgresSubscribeRetryTimer = null
    if (typeof existing.postgresSubscribeRetryAttempt !== 'number') existing.postgresSubscribeRetryAttempt = 0
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    if (existing.browserSubscription === undefined) existing.browserSubscription = null
    if (existing.browserSubscribePromise === undefined) existing.browserSubscribePromise = null
    if (existing.browserSubscribeRetryTimer === undefined) existing.browserSubscribeRetryTimer = null
    if (typeof existing.browserSubscribeRetryAttempt !== 'number') existing.browserSubscribeRetryAttempt = 0
    if (existing.beforeCloseHookRegistered === undefined) existing.beforeCloseHookRegistered = false
    return existing as BridgeState
  }
  const created: BridgeState = {
<<<<<<< HEAD
    publisherPool: undefined,
    publisherLifecycle: undefined,
    publisherInstrumentationDispose: undefined,
    listenerLifecycle: undefined,
    listenerClient: null,
    listenerConnectPromise: null,
    listenerReconnectTimer: null,
=======
    postgresSubscription: null,
    postgresSubscribePromise: null,
    postgresSubscribeRetryTimer: null,
    postgresSubscribeRetryAttempt: 0,
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    listeners: new Map(),
    browserSubscription: null,
    browserSubscribePromise: null,
    browserSubscribeRetryTimer: null,
    browserSubscribeRetryAttempt: 0,
    beforeCloseHookRegistered: false,
  }
  globalStore[CROSS_PROCESS_BRIDGE_STATE_KEY] = created
  return created
}

function computeRetryBackoffMs(attempt: number): number {
  const boundedAttempt = Math.max(0, Math.min(attempt, 10))
  return Math.min(TRANSPORT_RETRY_MAX_DELAY_MS, TRANSPORT_RETRY_BASE_DELAY_MS * (2 ** boundedAttempt))
}

function classifyBridgeEvent(event: string): BridgeEventClass {
  const definition = getDeclaredEvent(event)
  if (!definition) return 'unknown'
  if (definition.crossProcessBroadcast === true) return 'private'
  if (definition.clientBroadcast === true || definition.portalBroadcast === true) return 'browser'
  return 'unknown'
}

function hasPgListeners(state: BridgeState): boolean {
  if (state.listeners.size === 0) return false
  if (!isExplicitBrowserEventTransportSelected()) return true
  for (const lane of state.listeners.values()) {
    if (lane === 'private' || lane === 'all') return true
  }
  return false
}

function hasBrowserTransportListeners(state: BridgeState): boolean {
  if (!isExplicitBrowserEventTransportSelected() || state.listeners.size === 0) return false
  for (const lane of state.listeners.values()) {
    if (lane === 'browser' || lane === 'all') return true
  }
  return false
}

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
  const pool = new Pool({
    connectionString,
    max: PUBLISHER_POOL_MAX,
    connectionTimeoutMillis: BRIDGE_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: PUBLISHER_POOL_IDLE_TIMEOUT_MS,
    ...(ssl ? { ssl } : {}),
  })
  attachPublisherPoolErrorHandlers(pool)
  const disposeInstrumentation = instrumentDatabasePool(pool, 'events.publisher')
  try {
    state.publisherLifecycle = configureDatabaseTransport(pool, { id: 'events.publisher', kind: 'pool', mode: 'publish', channel: BRIDGE_CHANNEL })
    state.publisherInstrumentationDispose = disposeInstrumentation
    state.publisherPool = pool
    return pool
  } catch (error) {
    disposeInstrumentation()
    void pool.end().catch(() => undefined)
    throw error
  }
}

function listenerAcceptsEnvelope(
  listenerLane: CrossProcessBridgeLane,
  eventClass: BridgeEventClass,
  source: EnvelopeSource,
  explicitBrowserTransport: boolean,
): boolean {
  if (source === 'browser-transport') {
    if (eventClass !== 'browser') return false
    return listenerLane === 'browser' || listenerLane === 'all'
  }
  if (explicitBrowserTransport) {
    if (eventClass === 'browser') return false
    return listenerLane === 'private' || listenerLane === 'all'
  }
  if (listenerLane === 'all') return true
  if (listenerLane === 'browser') return eventClass === 'browser'
  return eventClass === 'private'
}

async function dispatchEnvelope(envelope: BridgeEnvelope, source: EnvelopeSource): Promise<void> {
  const explicitBrowserTransport = isExplicitBrowserEventTransportSelected()
  const eventClass = classifyBridgeEvent(envelope.event)

  // Alternate browser transport accepts declared browser/portal envelopes only.
  if (source === 'browser-transport' && eventClass !== 'browser') {
    logger.warn('Dropped non-browser event received on alternate browser transport', {
      event: envelope.event,
      lane: 'browser',
    })
    return
  }

  // Processes configured with an explicit alternate browser transport ignore
  // browser-class envelopes arriving from PostgreSQL, even during disconnect.
  if (source === 'postgres' && explicitBrowserTransport && eventClass === 'browser') {
    return
  }

  if (isDatabaseRuntimeEnabled()) {
    const tenantId = z.string().uuid().parse(envelope.options?.tenantId).toLowerCase()
    return runWithFreshDatabaseExecutionContext(
      { kind: 'tenant', tenantId, source: 'event', operation: envelope.event },
      () => dispatchScopedEnvelope(envelope, eventClass, source, explicitBrowserTransport),
    )
  }
  return dispatchScopedEnvelope(envelope, eventClass, source, explicitBrowserTransport)
}

function readTraceCarrier(raw: unknown): TelemetryTraceCarrier | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const carrier: TelemetryTraceCarrier = {}
  let hasEntry = false
  for (const [key, value] of Object.entries(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (typeof value === 'string' && value.length > 0) {
      carrier[key] = value
      hasEntry = true
    }
  }
  return hasEntry ? carrier : undefined
}

async function dispatchScopedEnvelope(
  envelope: BridgeEnvelope,
  eventClass: BridgeEventClass,
  source: EnvelopeSource,
  explicitBrowserTransport: boolean,
): Promise<void> {
  const deliver = async (): Promise<void> => {
    for (const [listener, listenerLane] of Array.from(getBridgeState().listeners.entries())) {
      if (!listenerAcceptsEnvelope(listenerLane, eventClass, source, explicitBrowserTransport)) {
        continue
      }
      try {
        await Promise.resolve(listener(envelope))
      } catch (error) {
        logger.error('Cross-process listener error', { event: envelope.event, err: error })
        reportTelemetryError(error, {
          module: 'events',
          code: 'events.cross_process_listener_failed',
          attributes: { event: envelope.event },
        })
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
}

function clearReconnectTimer(): void {
  const state = getBridgeState()
  if (!state.listenerReconnectTimer) return
  clearTimeout(state.listenerReconnectTimer)
  state.listenerReconnectTimer = null
}

function clearBrowserSubscribeRetryTimer(): void {
  const state = getBridgeState()
  if (!state.browserSubscribeRetryTimer) return
  clearTimeout(state.browserSubscribeRetryTimer)
  state.browserSubscribeRetryTimer = null
}

<<<<<<< HEAD
async function closeListenerClient(): Promise<void> {
  const state = getBridgeState()
  if (!state.listenerClient) return
  const client = state.listenerClient
  const lifecycle = state.listenerLifecycle
  state.listenerClient = null
  state.listenerLifecycle = undefined
  try {
    client.removeAllListeners('notification')
    client.removeAllListeners('error')
    client.removeAllListeners('end')
    await client.end()
  } catch {
    // Ignore shutdown errors.
  } finally {
    lifecycle?.dispose()
=======
function clearPostgresSubscribeRetryTimer(): void {
  const state = getBridgeState()
  if (!state.postgresSubscribeRetryTimer) return
  clearTimeout(state.postgresSubscribeRetryTimer)
  state.postgresSubscribeRetryTimer = null
}

async function closePostgresSubscription(): Promise<void> {
  clearPostgresSubscribeRetryTimer()
  const state = getBridgeState()
  const handle = state.postgresSubscription
  state.postgresSubscription = null
  state.postgresSubscribePromise = null
  state.postgresSubscribeRetryAttempt = 0
  if (!handle) return
  try {
    await handle.unsubscribe()
  } catch (error) {
    logger.warn('Failed to unsubscribe PostgreSQL cross-process listener', { err: error })
    reportTelemetryError(new Error('Failed to unsubscribe PostgreSQL cross-process listener'), {
      module: 'events',
      code: 'events.postgres_unsubscribe_failed',
    })
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  }
}

async function closeBrowserSubscription(): Promise<void> {
  clearBrowserSubscribeRetryTimer()
  const state = getBridgeState()
  const handle = state.browserSubscription
  state.browserSubscription = null
  state.browserSubscribePromise = null
  state.browserSubscribeRetryAttempt = 0
  clearBrowserEventTransportSubscriptionState()
  if (handle) await unsubscribeBrowserTransport(handle)
}

async function unsubscribeBrowserTransport(handle: EventTransportSubscriptionHandle): Promise<void> {
  try {
    await handle.unsubscribe()
  } catch {
    const message = 'Failed to unsubscribe browser event transport'
    const code = 'events.browser_transport_unsubscribe_failed'
    logger.warn(message, { lane: 'browser', code })
    reportTelemetryError(new Error(message), { module: 'events', code })
  }
}

function scheduleReconnect(): void {
  const state = getBridgeState()
  if (state.listenerReconnectTimer || !hasPgListeners(state)) return
  state.listenerReconnectTimer = setTimeout(() => {
    getBridgeState().listenerReconnectTimer = null
    void ensureCrossProcessListener()
  }, RECONNECT_DELAY_MS)
}

function isPermanentBrowserTransportError(error: unknown): boolean {
  if (!isEventTransportError(error)) return false
  return error.code === 'invalid_configuration'
    || error.code === 'invalid_registration'
    || error.code === 'not_registered'
    || error.code === 'incompatible_provider'
    || error.code === 'enterprise_required'
}

function scheduleBrowserTransportSubscribeRetry(): void {
  const state = getBridgeState()
  if (state.browserSubscribeRetryTimer || !hasBrowserTransportListeners(state)) return
  const delayMs = computeRetryBackoffMs(state.browserSubscribeRetryAttempt)
  state.browserSubscribeRetryAttempt += 1
  const timer = setTimeout(() => {
    getBridgeState().browserSubscribeRetryTimer = null
    void ensureBrowserTransportListener()
  }, delayMs)
  if (typeof timer.unref === 'function') timer.unref()
  state.browserSubscribeRetryTimer = timer
}

<<<<<<< HEAD
function ensureBeforeCloseHookRegistered(): void {
  const state = getBridgeState()
  if (state.beforeCloseHookRegistered) return
  state.beforeCloseHookRegistered = true
  registerEventTransportBeforeCloseHook(async () => {
    await closeBrowserSubscription()
  })
=======
function schedulePostgresSubscribeRetry(): void {
  const state = getBridgeState()
  if (state.postgresSubscribeRetryTimer || !hasPgListeners(state)) return
  const delayMs = computeRetryBackoffMs(state.postgresSubscribeRetryAttempt)
  state.postgresSubscribeRetryAttempt += 1
  const timer = setTimeout(() => {
    getBridgeState().postgresSubscribeRetryTimer = null
    void ensureCrossProcessListener()
  }, delayMs)
  if (typeof timer.unref === 'function') timer.unref()
  state.postgresSubscribeRetryTimer = timer
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
}

async function ensureBrowserTransportListener(): Promise<void> {
  const state = getBridgeState()
  if (!hasBrowserTransportListeners(state)) return
  if (state.browserSubscription) return
  if (state.browserSubscribePromise) {
    await state.browserSubscribePromise
    return
  }

  ensureBeforeCloseHookRegistered()

  const subscribePromise: Promise<void> = Promise.resolve().then(async () => {
    try {
      await ensureEventTransportsInitialized()
      if (state.browserSubscribePromise !== subscribePromise) return
      const runtime = getActiveBrowserEventTransport()
      if (!runtime) {
        reportBrowserEventTransportSubscriptionState('unavailable', 'not_initialized')
        return
      }
      if (!hasBrowserTransportListeners(getBridgeState())) return

      let handle: EventTransportSubscriptionHandle | undefined
      handle = await runtime.subscribe({
        onMessage: async (serialized) => {
          try {
            const parsed = JSON.parse(serialized) as BridgeEnvelope
            if (!parsed || typeof parsed.event !== 'string') return
            await dispatchEnvelope(parsed, 'browser-transport')
          } catch {
            const code = 'events.browser_transport_message_failed'
            logger.warn('Failed to process browser event transport message', {
              providerId: runtime.id,
              lane: 'browser',
              code,
            })
            reportTelemetryError(new Error('Failed to process browser event transport message'), {
              module: 'events',
              code,
            })
          }
        },
        onStateChange: (nextState, reasonCode) => {
          if (state.browserSubscribePromise === subscribePromise || (handle && state.browserSubscription === handle)) {
            reportBrowserEventTransportSubscriptionState(nextState, reasonCode)
          }
        },
      })

      const currentState = getBridgeState()
      if (currentState.browserSubscribePromise !== subscribePromise) {
        await unsubscribeBrowserTransport(handle)
        return
      }
      if (!hasBrowserTransportListeners(currentState)) {
        await unsubscribeBrowserTransport(handle)
        clearBrowserEventTransportSubscriptionState()
        return
      }
      currentState.browserSubscription = handle
      currentState.browserSubscribeRetryAttempt = 0
      clearBrowserSubscribeRetryTimer()
      reportBrowserEventTransportSubscriptionState(
        handle.state,
        handle.state === 'unavailable' ? 'connecting' : undefined,
      )
    } catch (error) {
      if (state.browserSubscribePromise !== subscribePromise) return
      const reasonCode = isEventTransportError(error) ? error.code : 'unavailable'
      reportBrowserEventTransportSubscriptionState('unavailable', reasonCode)
      const diagnostics = getBrowserEventTransportDiagnostics()
      const message = 'Browser event transport subscription failed'
      const code = 'events.browser_transport_subscription_failed'
      logger.warn(message, {
        code,
        providerId: diagnostics.providerId,
        lane: diagnostics.lane,
        state: diagnostics.state,
        reasonCode,
      })
      reportTelemetryError(new Error(message), { module: 'events', code })
      if (!isPermanentBrowserTransportError(error)) {
        scheduleBrowserTransportSubscribeRetry()
      }
    }
  }).finally(() => {
    if (state.browserSubscribePromise === subscribePromise) state.browserSubscribePromise = null
  })

  state.browserSubscribePromise = subscribePromise
  await subscribePromise
}

async function ensureCrossProcessListener(): Promise<void> {
  const state = getBridgeState()
  if (state.listenerClient || state.listenerConnectPromise || !hasPgListeners(state)) return
  const connectionString = getPgBridgeConnectionString()
  if (!connectionString) return

<<<<<<< HEAD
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
        void dispatchEnvelope(parsed, 'postgres').catch(() => {
          const message = 'Cross-process event boundary rejected'
          const code = 'events.postgres_dispatch_rejected'
          logger.warn(message, { code })
          reportTelemetryError(new Error(message), { module: 'events', code })
        })
      } catch (error) {
        logger.warn('Failed to parse cross-process bridge payload', { err: error })
=======
  ensureLifecycleHooksRegistered()
  let subscribePromise!: Promise<void>
  subscribePromise = (async () => {
    const transport = await resolvePostgresEventTransport()
    if (state.postgresSubscribePromise !== subscribePromise || !hasPgListeners(state)) return
    const handle = await transport.subscribe({
      onMessage: (serialized) => {
        try {
          const parsed = JSON.parse(serialized) as BridgeEnvelope
          if (!parsed || typeof parsed.event !== 'string') return
          void dispatchEnvelope(parsed, 'postgres').catch(() => {
            const message = 'Cross-process event boundary rejected'
            const code = 'events.postgres_dispatch_rejected'
            logger.warn(message, { code })
            reportTelemetryError(new Error(message), { module: 'events', code })
          })
        } catch (error) {
          logger.warn('Failed to parse cross-process bridge payload', { err: error })
          reportTelemetryError(new Error('Failed to parse cross-process bridge payload'), {
            module: 'events',
            code: 'events.postgres_payload_parse_failed',
          })
        }
      },
      onStateChange: () => {
        // Default PostgreSQL listener preserves its own reconnect loop and stream lifecycle.
      },
    })

    const currentState = getBridgeState()
    if (currentState.postgresSubscribePromise !== subscribePromise || !hasPgListeners(currentState)) {
      await handle.unsubscribe().catch(() => undefined)
      return
    }
    currentState.postgresSubscription = handle
    currentState.postgresSubscribeRetryAttempt = 0
    clearPostgresSubscribeRetryTimer()
  })()
    .catch((error) => {
      logger.warn('Cross-process event bridge listener failed', { err: error })
      reportTelemetryError(new Error('Cross-process event bridge listener failed'), {
        module: 'events',
        code: 'events.postgres_listener_init_failed',
      })
      schedulePostgresSubscribeRetry()
    })
    .finally(() => {
      if (state.postgresSubscribePromise === subscribePromise) {
        state.postgresSubscribePromise = null
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
      }
    })

    const handleDisconnect = () => {
      if (getBridgeState().listenerClient === client) void closeListenerClient().finally(scheduleReconnect)
      else scheduleReconnect()
    }

    client.on('error', handleDisconnect)
    client.on('end', handleDisconnect)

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

export async function waitForBrowserEventTransportReady(
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (!isExplicitBrowserEventTransportSelected()) return true
  const state = getBridgeState()
  if (getBrowserEventTransportState() === 'ready') return true
  if (hasBrowserTransportListeners(state) && !state.browserSubscription) {
    const timeoutMs = options.timeoutMs ?? BRIDGE_CONNECTION_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        ensureBrowserTransportListener(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  return getBrowserEventTransportState() === 'ready'
}

export async function publishCrossProcessEvent(
  event: string,
  payload: EventPayload,
  options?: EmitOptions,
): Promise<void> {
  if (isDatabaseRuntimeEnabled()) {
    const tenantId = z.string().uuid().parse(options?.tenantId).toLowerCase()
    const current = await resolveCurrentDatabaseExecutionContext()
    if (!current || current.kind !== 'tenant' || current.tenantId !== tenantId) throw new Error('[internal] Cross-process event requires its active canonical tenant')
  }

  const explicitBrowserTransport = isExplicitBrowserEventTransportSelected()
  const eventClass = classifyBridgeEvent(event)

  if (explicitBrowserTransport && eventClass === 'unknown') {
    logger.warn('Dropped cross-process event with unknown classification while alternate browser transport is active', {
      event,
      lane: 'browser',
    })
    return
  }

  const useBrowserTransport = explicitBrowserTransport && eventClass === 'browser'
  let pool: InstanceType<typeof Pool> | null = null
  if (!useBrowserTransport) {
    pool = getPublisherPool()
    if (!pool) return
  }

  const bridgeOptions = options
    && Object.prototype.hasOwnProperty.call(options, 'tenantId')
    && options.tenantId === undefined
    ? { ...options, tenantId: null }
    : options

  const definition = getDeclaredEvent(event)
  const clientPayloadFields = definition?.clientPayloadFields
  const browserOnly = definition?.clientBroadcast === true
    && definition.portalBroadcast !== true
    && definition.crossProcessBroadcast !== true
  const bridgePayload = browserOnly && clientPayloadFields
    ? projectClientEventPayload((payload ?? {}) as Record<string, unknown>, [
      ...clientPayloadFields, ...TRUNCATED_AUDIENCE_SCALAR_KEYS, ...TRUNCATED_AUDIENCE_LIST_KEYS,
    ])
    : payload

  const traceCarrier = captureTelemetryTrace()
  const envelope: BridgeEnvelope = {
    event,
    payload: bridgePayload,
    options: bridgeOptions,
    originPid: process.pid,
    originInstanceId: CROSS_PROCESS_EVENT_INSTANCE_ID,
    ...(traceCarrier ? { _trace: traceCarrier } : {}),
  }

  const serialized = serializeWithinLimit(envelope)
  if (!serialized) {
    logger.warn('Cross-process event dropped: payload exceeds size limit', { event, maxBytes: MAX_MESSAGE_BYTES })
    return
  }

  if (useBrowserTransport) {
    try {
      await ensureEventTransportsInitialized()
      const runtime = getActiveBrowserEventTransport()
      if (!runtime) {
        const diagnostics = getBrowserEventTransportDiagnostics()
        logger.warn('Browser event transport unavailable during publish; event skipped without PostgreSQL fallback', {
          providerId: diagnostics.providerId,
          lane: diagnostics.lane,
          state: diagnostics.state,
        })
        return
      }
      await runtime.publish(serialized)
    } catch (error) {
      const diagnostics = getBrowserEventTransportDiagnostics()
      const reasonCode = isEventTransportError(error) ? error.code : 'publish_failed'
      logger.warn('Browser event transport publish failed; event skipped without PostgreSQL fallback', {
        providerId: diagnostics.providerId,
        lane: diagnostics.lane,
        state: diagnostics.state,
        reasonCode,
      })
      try {
        getTelemetryRuntime()?.reportError(error, {
          module: 'events',
          code: 'events.browser_transport_publish_failed',
        })
      } catch {
        // ignore telemetry errors during best-effort browser hint publish
      }
    }
    return
  }

  await getBridgeState().publisherLifecycle?.ready()
  await pool!.query('SELECT pg_notify($1, $2)', [BRIDGE_CHANNEL, serialized])
}

function fitsMessageLimit(serialized: string): boolean {
  return Buffer.byteLength(serialized, 'utf8') <= MAX_MESSAGE_BYTES
}

function serializeWithOptionalTrace(envelope: BridgeEnvelope): string | null {
  const serialized = JSON.stringify(envelope)
  if (fitsMessageLimit(serialized)) return serialized
  if (!envelope._trace) return null

  const withoutTrace = JSON.stringify({ ...envelope, _trace: undefined })
  return fitsMessageLimit(withoutTrace) ? withoutTrace : null
}

/** Oversize browser-facing envelopes degrade to a scoped entity ref; private coordination is never reshaped, only dropped. */
function serializeWithinLimit(envelope: BridgeEnvelope): string | null {
  const serialized = serializeWithOptionalTrace(envelope)
  if (serialized) return serialized
  if (isPrivateCrossProcessBroadcastEvent(envelope.event)) return null
  const truncated = serializeWithOptionalTrace({ ...envelope, payload: buildTruncatedPayload(envelope.payload) })
  if (!truncated) return null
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

export function registerCrossProcessEventListener(
  listener: CrossProcessEventListener,
  options?: CrossProcessListenerOptions,
): () => void {
  const state = getBridgeState()
  const lane: CrossProcessBridgeLane = options?.lane ?? 'all'
  state.listeners.set(listener, lane)

  if (hasPgListeners(state)) {
    void ensureCrossProcessListener()
  }
  if (hasBrowserTransportListeners(state)) {
    void ensureBrowserTransportListener()
  }

  return () => {
    const currentState = getBridgeState()
    currentState.listeners.delete(listener)
    if (!hasPgListeners(currentState)) {
      clearReconnectTimer()
      void closeListenerClient()
    }
    if (!hasBrowserTransportListeners(currentState)) {
      void closeBrowserSubscription()
    }
  }
}
