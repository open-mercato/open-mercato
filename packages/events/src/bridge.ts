import { z } from 'zod'
import { configureDatabaseTransport, isDatabaseRuntimeEnabled, resolveCurrentDatabaseExecutionContext, runWithFreshDatabaseExecutionContext, type DatabasePoolLifecycle } from '@open-mercato/shared/lib/db/runtime'
import { randomUUID } from 'node:crypto'
import { Client, Pool } from 'pg'
import { getSslConfig } from '@open-mercato/shared/lib/db/ssl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { captureTelemetryTrace, getTelemetryRuntime, type TelemetryTraceCarrier } from '@open-mercato/shared/lib/telemetry/runtime'
import { getDeclaredEvent, isPrivateCrossProcessBroadcastEvent } from '@open-mercato/shared/modules/events'
import { projectClientEventPayload } from './client-event-payload'
import type { EmitOptions, EventPayload } from './types'

const BRIDGE_CHANNEL = 'om_event_bridge'
const MAX_MESSAGE_BYTES = 7_000
const RECONNECT_DELAY_MS = 1_000
const TRUNCATED_ENTITY_REF_KEYS = ['id', 'entityId', 'entityType'] as const
const TRUNCATED_AUDIENCE_SCALAR_KEYS = ['tenantId', 'organizationId', 'recipientUserId', 'recipientRoleId'] as const
const TRUNCATED_AUDIENCE_LIST_KEYS = ['organizationIds', 'recipientUserIds', 'recipientRoleIds'] as const
const CROSS_PROCESS_EVENT_INSTANCE_ID_KEY = '__openMercatoCrossProcessEventInstanceId__'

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
  _trace?: TelemetryTraceCarrier
}

type CrossProcessEventListener = (envelope: BridgeEnvelope) => void | Promise<void>
type PgNotificationMessage = {
  channel: string
  payload?: string
}

let publisherPool: InstanceType<typeof Pool> | null | undefined
let publisherLifecycle: DatabasePoolLifecycle | undefined
let listenerLifecycle: DatabasePoolLifecycle | undefined
let listenerClient: InstanceType<typeof Client> | null = null
let listenerConnectPromise: Promise<void> | null = null
let listenerReconnectTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<CrossProcessEventListener>()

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

function getPublisherPool(): InstanceType<typeof Pool> | null {
  if (publisherPool !== undefined) return publisherPool
  const connectionString = getPgBridgeConnectionString()
  if (!connectionString) {
    publisherPool = null
    return null
  }
  const ssl = getSslConfig()
  const pool = new Pool({
    connectionString,
    max: 2,
    ...(ssl ? { ssl } : {}),
  })
  try {
    publisherLifecycle = configureDatabaseTransport(pool, { id: 'events.publisher', kind: 'pool', mode: 'publish', channel: BRIDGE_CHANNEL })
    publisherPool = pool
    return pool
  } catch (error) {
    void pool.end().catch(() => undefined)
    throw error
  }
}

async function dispatchEnvelope(envelope: BridgeEnvelope): Promise<void> {
  if (isDatabaseRuntimeEnabled()) {
    const tenantId = z.string().uuid().parse(envelope.options?.tenantId).toLowerCase()
    return runWithFreshDatabaseExecutionContext({ kind: 'tenant', tenantId, source: 'event', operation: envelope.event }, () => dispatchScopedEnvelope(envelope))
  }
  return dispatchScopedEnvelope(envelope)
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

async function dispatchScopedEnvelope(envelope: BridgeEnvelope): Promise<void> {
  const deliver = async (): Promise<void> => {
    for (const listener of listeners) {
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
}

function clearReconnectTimer(): void {
  if (!listenerReconnectTimer) return
  clearTimeout(listenerReconnectTimer)
  listenerReconnectTimer = null
}

async function closeListenerClient(): Promise<void> {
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

function scheduleReconnect(): void {
  if (listenerReconnectTimer || listeners.size === 0) return
  listenerReconnectTimer = setTimeout(() => {
    listenerReconnectTimer = null
    void ensureCrossProcessListener()
  }, RECONNECT_DELAY_MS)
}

async function ensureCrossProcessListener(): Promise<void> {
  if (listenerClient || listenerConnectPromise || listeners.size === 0) return
  const connectionString = getPgBridgeConnectionString()
  if (!connectionString) return

  listenerConnectPromise = (async () => {
    const ssl = getSslConfig()
    const client = new Client({
      connectionString,
      ...(ssl ? { ssl } : {}),
    })

    client.on('notification', (message: PgNotificationMessage) => {
      if (message.channel !== BRIDGE_CHANNEL || !message.payload) return
      try {
        const parsed = JSON.parse(message.payload) as BridgeEnvelope
        if (!parsed || typeof parsed.event !== 'string') return
        void dispatchEnvelope(parsed).catch((error: unknown) => logger.warn('Cross-process event boundary rejected', { err: error }))
      } catch (error) {
        logger.warn('Failed to parse cross-process bridge payload', { err: error })
      }
    })

    const handleDisconnect = () => {
      if (listenerClient === client) void closeListenerClient().finally(scheduleReconnect)
      else scheduleReconnect()
    }

    client.on('error', handleDisconnect)
    client.on('end', handleDisconnect)

    const lifecycle = configureDatabaseTransport(client, { id: 'events.listener', kind: 'client', mode: 'listen', channel: BRIDGE_CHANNEL })
    try {
      await client.connect()
      await lifecycle.ready()
      await client.query(`LISTEN ${BRIDGE_CHANNEL}`)
      listenerClient = client
      listenerLifecycle = lifecycle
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
      listenerConnectPromise = null
    })

  await listenerConnectPromise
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
  const pool = getPublisherPool()
  if (!pool) return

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

  await publisherLifecycle?.ready()
  await pool.query('SELECT pg_notify($1, $2)', [BRIDGE_CHANNEL, serialized])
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

export function registerCrossProcessEventListener(listener: CrossProcessEventListener): () => void {
  listeners.add(listener)
  void ensureCrossProcessListener()

  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      clearReconnectTimer()
      void closeListenerClient()
    }
  }
}
