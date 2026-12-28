/**
 * SSE Event Stream — DOM Event Bridge
 *
 * Server-Sent Events endpoint that bridges server-side events to the browser.
 * Only events with `clientBroadcast: true` in their EventDefinition are sent.
 * Events are scoped to the authenticated user's tenant.
 *
 * Client consumer: `packages/ui/src/backend/injection/eventBridge.ts`
 */

import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveRequestContext } from '@open-mercato/shared/lib/api/context'
import type { AuthPrincipalService, OrganizationScopeService } from '@open-mercato/shared/lib/auth/principal-service'
import { isUuid } from '@open-mercato/shared/lib/crud/ids'
import {
  runDetachedFromDatabaseExecutionContext,
  runWithFreshDatabaseExecutionContext,
} from '@open-mercato/shared/lib/db/runtime'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveSseConnectionBounds } from '@open-mercato/shared/lib/sse/connectionBounds'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { getDeclaredEvent } from '@open-mercato/shared/modules/events'
import {
  CROSS_PROCESS_EVENT_INSTANCE_ID,
  registerCrossProcessEventListener,
  registerGlobalEventTap,
} from '../../../../bus'
import { waitForBrowserEventTransportReady } from '../../../../bridge'
import {
  getBrowserEventTransportState,
  isExplicitBrowserEventTransportSelected,
  onBrowserEventTransportStateChange,
} from '../../../../transport'
import { projectClientEventPayload } from '../../../../client-event-payload'
import type { EmitOptions } from '../../../../types'

export const metadata = {
  GET: {
    requireAuth: true,
    rateLimit: {
      points: 60,
      duration: 60,
      keyPrefix: 'events-stream',
    },
  },
}

const HEARTBEAT_INTERVAL_MS = 30_000
const MAX_PAYLOAD_BYTES = 4096
const DEFAULT_MAX_CONNECTIONS_PER_USER = 10
const DEFAULT_MAX_CONNECTIONS = 1_000
const STREAM_STATE_KEY = Symbol.for('@open-mercato/events.streamState')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const logger = createLogger('events').child({ component: 'stream' })

type SseConnectionIdentity = {
  tenantId: string
  selectedId: string | null
  filterIds: string[] | null
  userId: string
  roleIds: string[]
  roleNames: string[]
}

type SseConnection = {
  identity: SseConnectionIdentity
  send: (data: string) => void
  close: () => void
}

type StreamState = {
  connections: Set<SseConnection>
  globalTapRegistered: boolean
}

function getStreamState(): StreamState {
  const scope = globalThis as typeof globalThis & { [STREAM_STATE_KEY]?: StreamState }
  if (!scope[STREAM_STATE_KEY]) {
    scope[STREAM_STATE_KEY] = {
      connections: new Set<SseConnection>(),
      globalTapRegistered: false,
    }
  }
  return scope[STREAM_STATE_KEY]!
}

function resolveMaxConnectionsPerUser(): number {
  return parseNumberWithDefault(
    process.env.OM_EVENTS_SSE_MAX_CONNECTIONS_PER_USER,
    DEFAULT_MAX_CONNECTIONS_PER_USER,
    { integer: true, min: 1 },
  )
}

function resolveMaxConnections(): number {
  return parseNumberWithDefault(
    process.env.OM_EVENTS_SSE_MAX_CONNECTIONS,
    DEFAULT_MAX_CONNECTIONS,
    { integer: true, min: 1 },
  )
}

function normalizeId(input: unknown): string | null {
  return typeof input === 'string' && input.trim().length > 0 ? input.trim() : null
}

function normalizeIdList(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  return Array.from(new Set(
    input
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
  )).sort((left, right) => left.localeCompare(right))
}

function normalizeRoleIds(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  return Array.from(new Set(
    input
      .filter((role): role is string => typeof role === 'string')
      .map((role) => role.trim())
      .filter((role) => role.length > 0)
      .map((role) => (UUID_RE.test(role) ? role.toLowerCase() : role)),
  )).sort((left, right) => left.localeCompare(right))
}

function normalizeRoleNames(input: unknown): string[] {
  return normalizeIdList(input)
}

function resolveOrganizationScopeService(
  ctx: Awaited<ReturnType<typeof resolveRequestContext>>['ctx'],
): OrganizationScopeService | null {
  try {
    const service = ctx.container.resolve<OrganizationScopeService>('organizationScopeService')
    return service && typeof service.resolveForRequest === 'function' ? service : null
  } catch (error) {
    logger.warn('Failed to resolve organizationScopeService for SSE stream', { err: error })
    reportTelemetryError(error, {
      module: 'events',
      code: 'events.stream_org_scope_service_unavailable',
    })
    return null
  }
}

function resolveAuthPrincipalService(
  ctx: Awaited<ReturnType<typeof resolveRequestContext>>['ctx'],
): AuthPrincipalService | null {
  const container = ctx.container as unknown as {
    hasRegistration?: (name: string) => boolean
    resolve: <T = unknown>(name: string) => T
  }
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration('authPrincipalService')) {
      return null
    }
    const service = container.resolve<AuthPrincipalService>('authPrincipalService')
    return service && typeof service.resolveActiveUserRoleIds === 'function' ? service : null
  } catch {
    return null
  }
}

async function disposeContainer(container: unknown): Promise<void> {
  const disposable = container as { dispose?: () => Promise<void> | void } | null | undefined
  if (typeof disposable?.dispose !== 'function') return
  try {
    await disposable.dispose()
  } catch (error) {
    logger.warn('Failed to dispose SSE request container', { err: error })
    reportTelemetryError(error, {
      module: 'events',
      code: 'events.stream_container_dispose_failed',
    })
  }
}

async function resolveConnectionIdentity(
  ctx: Awaited<ReturnType<typeof resolveRequestContext>>['ctx'],
  request: Request,
): Promise<SseConnectionIdentity | null> {
  const canonicalTenantId = normalizeId(ctx.auth?.tenantId)
  const userId = normalizeId(ctx.auth?.sub)
  if (!canonicalTenantId || !userId) return null
  const organizationScopeService = resolveOrganizationScopeService(ctx)
  if (!organizationScopeService) return null
  const scope = await organizationScopeService.resolveForRequest({ auth: ctx.auth, request })
  const tenantId = normalizeId(scope.tenantId)
  if (!tenantId || tenantId !== canonicalTenantId || scope.selectionRejected) return null

  const selectedId = normalizeId(scope.selectedId)
  const allowedIds = Array.isArray(scope.allowedIds) ? normalizeIdList(scope.allowedIds) : null
  if (selectedId && allowedIds !== null && !allowedIds.includes(selectedId)) {
    return null
  }

  let filterIds: string[] | null
  if (scope.filterIds === null && allowedIds === null) {
    filterIds = null
  } else if (Array.isArray(scope.filterIds)) {
    const normalizedFilterIds = normalizeIdList(scope.filterIds)
    filterIds = allowedIds !== null
      ? normalizedFilterIds.filter((id) => allowedIds.includes(id))
      : normalizedFilterIds
  } else if (selectedId) {
    filterIds = [selectedId]
  } else if (allowedIds !== null) {
    filterIds = allowedIds
  } else {
    filterIds = []
  }

  let roleIds: string[] = []
  // Role grants apply to one organization. A parent selection can expand to
  // children, so use the effective audience and never guess a home organization.
  const roleScopeOrgId = filterIds?.length === 1 ? filterIds[0] : null
  const authPrincipalService = isUuid(roleScopeOrgId) && (!selectedId || selectedId === roleScopeOrgId)
    ? resolveAuthPrincipalService(ctx)
    : null
  if (authPrincipalService && roleScopeOrgId) {
    try {
      const resolvedRoleIds = await authPrincipalService.resolveActiveUserRoleIds(userId, {
        tenantId,
        organizationId: roleScopeOrgId,
      })
      roleIds = normalizeRoleIds(resolvedRoleIds)
    } catch (error) {
      logger.warn('Failed to resolve canonical user role IDs for SSE stream', { err: error })
      reportTelemetryError(error, {
        module: 'events',
        code: 'events.stream_role_resolution_failed',
      })
      return null
    }
  }

  return {
    tenantId,
    selectedId,
    filterIds,
    userId,
    roleIds,
    roleNames: normalizeRoleNames(ctx.auth?.roles),
  }
}

function stringListsMatch(left: string[] | null, right: string[] | null): boolean {
  if (left === null || right === null) return left === right
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function identitiesMatch(left: SseConnectionIdentity, right: SseConnectionIdentity): boolean {
  return left.tenantId === right.tenantId
    && left.selectedId === right.selectedId
    && stringListsMatch(left.filterIds, right.filterIds)
    && left.userId === right.userId
    && stringListsMatch(left.roleIds, right.roleIds)
    && stringListsMatch(left.roleNames, right.roleNames)
}

function hasApiKeyCredentials(req: Request): boolean {
  if ((req.headers.get('x-api-key') ?? '').trim().length > 0) return true
  const authorization = (req.headers.get('authorization') ?? '').trim()
  return /^apikey(?:\s|$)/i.test(authorization)
}

function createAuthRevalidationRequest(req: Request): Request {
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
  })
}

function collectStringValues(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const values: string[] = []
  for (const value of input) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    values.push(trimmed)
  }
  return values
}

function normalizeAudience(data: Record<string, unknown>, options?: EmitOptions): {
  tenantId: string | null
  organizationScopes: string[]
  recipientUserScopes: string[]
  recipientRoleScopes: string[]
} {
  const hasTrustedScope = options != null
    && Object.prototype.hasOwnProperty.call(options, 'tenantId')
  const inferredTenant = hasDatabaseInferredTenant(options)
  const trustedTenantId = normalizeId(options?.tenantId)
  const payloadTenantId = normalizeId(data.tenantId)
  let tenantId = hasTrustedScope ? trustedTenantId : payloadTenantId

  const organizationScopes = new Set<string>()
  const trustedOrganizationId = normalizeId(options?.organizationId)
  if (hasTrustedScope) {
    if (trustedOrganizationId) organizationScopes.add(trustedOrganizationId)
    for (const organizationId of collectStringValues(options?.organizationIds)) {
      organizationScopes.add(organizationId)
    }
    if (inferredTenant && organizationScopes.size === 0) {
      if (payloadTenantId && trustedTenantId && payloadTenantId.toLowerCase() !== trustedTenantId.toLowerCase()) {
        tenantId = null
      } else {
        const payloadOrgId = normalizeId(data.organizationId)
        if (payloadOrgId) organizationScopes.add(payloadOrgId)
        for (const organizationId of collectStringValues(data.organizationIds)) {
          organizationScopes.add(organizationId)
        }
      }
    }
  } else {
    const payloadOrgId = normalizeId(data.organizationId)
    if (payloadOrgId) {
      organizationScopes.add(payloadOrgId)
    }
    for (const organizationId of collectStringValues(data.organizationIds)) {
      organizationScopes.add(organizationId)
    }
  }

  const recipientUserScopes = new Set<string>()
  const recipientUserId = normalizeId(data.recipientUserId)
  if (recipientUserId) {
    recipientUserScopes.add(recipientUserId)
  }
  for (const userId of collectStringValues(data.recipientUserIds)) {
    recipientUserScopes.add(userId)
  }

  const recipientRoleScopes = new Set<string>()
  const recipientRoleId = normalizeId(data.recipientRoleId)
  if (recipientRoleId) {
    recipientRoleScopes.add(recipientRoleId)
  }
  for (const roleId of collectStringValues(data.recipientRoleIds)) {
    recipientRoleScopes.add(roleId)
  }

  if (inferredTenant && organizationScopes.size === 0 && recipientUserScopes.size === 0) {
    tenantId = null
  }

  return {
    tenantId,
    organizationScopes: Array.from(organizationScopes),
    recipientUserScopes: Array.from(recipientUserScopes),
    recipientRoleScopes: Array.from(recipientRoleScopes),
  }
}

function matchesAudience(conn: SseConnection, audience: ReturnType<typeof normalizeAudience>): boolean {
  if (!audience.tenantId) return false
  if (conn.identity.tenantId !== audience.tenantId) return false

  if (audience.organizationScopes.length > 0 && conn.identity.filterIds !== null) {
    const orgMatched = audience.organizationScopes.some(
      (organizationId) => conn.identity.filterIds!.includes(organizationId),
    )
    if (!orgMatched) return false
  }

  if (audience.recipientUserScopes.length > 0 && !audience.recipientUserScopes.includes(conn.identity.userId)) {
    return false
  }

  if (audience.recipientRoleScopes.length > 0) {
    const roleMatched = audience.recipientRoleScopes.some((target) => {
      if (UUID_RE.test(target)) {
        return conn.identity.roleIds.includes(target.toLowerCase())
      }
      return conn.identity.roleIds.includes(target)
        || conn.identity.roleNames.includes(target)
    })
    if (!roleMatched) return false
  }

  return true
}

async function broadcastEventToConnections(
  eventName: string,
  payload: Record<string, unknown>,
  options?: EmitOptions,
): Promise<void> {
  const { connections } = getStreamState()
  if (!eventName || connections.size === 0) return

  const definition = getDeclaredEvent(eventName)
  if (!definition?.clientBroadcast) return

  const source = payload ?? {}
  const audience = normalizeAudience(source, options)
  const data = definition.clientPayloadFields
    ? projectClientEventPayload(source, definition.clientPayloadFields)
    : source

  const organizationId = audience.organizationScopes[0] ?? ''
  let ssePayload = buildSsePayload(eventName, data, organizationId)

  if (new TextEncoder().encode(ssePayload).length > MAX_PAYLOAD_BYTES) {
    ssePayload = buildTruncatedPayload(eventName, data, organizationId)
    if (new TextEncoder().encode(ssePayload).length > MAX_PAYLOAD_BYTES) {
      logger.warn('Event payload exceeds size limit, skipping', { event: eventName, maxBytes: MAX_PAYLOAD_BYTES })
      return
    }
  }

  for (const conn of connections) {
    if (!matchesAudience(conn, audience)) continue

    try {
      conn.send(ssePayload)
    } catch {
      // Connection may have been closed; cleanup happens via abort handler
    }
  }
}

function buildSsePayload(eventName: string, data: Record<string, unknown>, organizationId: string): string {
  return JSON.stringify({
    id: eventName,
    payload: data,
    timestamp: Date.now(),
    organizationId,
  })
}

function buildTruncatedPayload(eventName: string, data: Record<string, unknown>, organizationId: string): string {
  const entityRef: Record<string, unknown> = {
    truncated: true,
  }
  if (typeof data.id === 'string' && data.id.trim().length > 0) {
    entityRef.id = data.id.trim()
  }
  if (typeof data.entityId === 'string' && data.entityId.trim().length > 0) {
    entityRef.entityId = data.entityId.trim()
  }
  if (typeof data.entityType === 'string' && data.entityType.trim().length > 0) {
    entityRef.entityType = data.entityType.trim()
  }
  return JSON.stringify({
    id: eventName,
    payload: entityRef,
    timestamp: Date.now(),
    organizationId,
  })
}

/**
 * Ensure a process-wide event tap is registered (once).
 * This captures emits from all request-scoped EventBus instances.
 */
function ensureGlobalTapSubscription(): void {
  const state = getStreamState()
  if (state.globalTapRegistered) return
  state.globalTapRegistered = true

  registerGlobalEventTap(async (eventName, payload, options) => {
    await broadcastEventToConnections(eventName, (payload ?? {}) as Record<string, unknown>, options)
  })

  registerCrossProcessEventListener(async (envelope) => {
    // Every envelope this process publishes carries originInstanceId, so an
    // envelope without one can only come from an older process during a
    // rolling deploy and is always foreign. Falling back to originPid would
    // discard it whenever both containers run under the same pid — commonly
    // pid 1 — silently dropping browser events across the upgrade window.
    if (envelope.originInstanceId === CROSS_PROCESS_EVENT_INSTANCE_ID) return
    await broadcastEventToConnections(
      envelope.event,
      (envelope.payload ?? {}) as Record<string, unknown>,
      envelope.options,
    )
  }, { lane: 'browser' })

  onBrowserEventTransportStateChange((transportState) => {
    if (transportState !== 'unavailable') return
    for (const conn of Array.from(getStreamState().connections)) {
      conn.close()
    }
  })
}

export async function GET(req: Request): Promise<Response> {
  if (hasApiKeyCredentials(req)) {
    return new Response('Unauthorized', { status: 401 })
  }
  const { ctx } = await resolveRequestContext(req)
  let initialIdentity: SseConnectionIdentity | null = null
  try {
    if (ctx.auth?.isApiKey === true) {
      return new Response('Unauthorized', { status: 401 })
    }
    initialIdentity = await resolveConnectionIdentity(ctx, req)
  } finally {
    await disposeContainer(ctx.container)
  }
  if (!initialIdentity) {
    return new Response('Unauthorized', { status: 401 })
  }
  const authorizedIdentity = initialIdentity
  const { authRevalidationIntervalMs, connectionMaxAgeMs } = resolveSseConnectionBounds()

  ensureGlobalTapSubscription()

  if (isExplicitBrowserEventTransportSelected()) {
    const ready = await waitForBrowserEventTransportReady()
    if (!ready || getBrowserEventTransportState() !== 'ready') {
      const { t } = await resolveTranslations()
      return new Response(t('events.stream.transportUnavailable'), {
        status: 503,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': '2',
        },
      })
    }
  }

  const { connections } = getStreamState()
  const maxConnections = resolveMaxConnections()
  if (connections.size >= maxConnections) {
    return new Response('Too Many Requests', {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': '5',
      },
    })
  }
  const maxPerUser = resolveMaxConnectionsPerUser()
  let userConnections = 0
  for (const active of connections) {
    if (
      active.identity.tenantId === authorizedIdentity.tenantId
      && active.identity.userId === authorizedIdentity.userId
    ) {
      userConnections += 1
    }
  }
  if (userConnections >= maxPerUser) {
    return new Response('Too Many Requests', {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': '5',
      },
    })
  }

  const encoder = new TextEncoder()
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let authRevalidationTimer: ReturnType<typeof setInterval> | null = null
  let maxAgeTimer: ReturnType<typeof setTimeout> | null = null
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  let connection: SseConnection | null = null
  let authRevalidationInFlight = false
  let cleanedUp = false
  const onAbort = () => closeConnection()

  const stream = new ReadableStream({
    start(controller) {
      streamController = controller
      const send = (data: string) => {
        if (cleanedUp) return
        try {
          streamController?.enqueue(encoder.encode(`data: ${data}\n\n`))
        } catch {
          closeConnection()
        }
      }

      connection = {
        identity: authorizedIdentity,
        send,
        close: closeConnection,
      }
      connections.add(connection)
      if (isExplicitBrowserEventTransportSelected() && getBrowserEventTransportState() !== 'ready') {
        closeConnection()
        return
      }

      // Flush an initial comment so the runtime sends the response headers and
      // first body byte immediately. Without it, the streamed Response stays
      // unflushed until the first heartbeat (30s) or matching event, which
      // delays the browser EventSource `open` event — clients that gate work on
      // a "connected" signal would otherwise stall for up to 30s after mount.
      // Comment lines (`:` prefix) are ignored by EventSource message parsing.
      streamController.enqueue(encoder.encode(': connected\n\n'))

      // Start heartbeat to keep connection alive
      heartbeatTimer = setInterval(() => {
        try {
          streamController?.enqueue(encoder.encode(':heartbeat\ndata: :heartbeat\n\n'))
        } catch {
          closeConnection()
        }
      }, HEARTBEAT_INTERVAL_MS)

      authRevalidationTimer = setInterval(() => {
        void runInOwnedRequestScope(revalidateAuthorization).catch(closeConnection)
      }, authRevalidationIntervalMs)

      maxAgeTimer = setTimeout(() => {
        closeConnection()
      }, connectionMaxAgeMs)
    },
    cancel() {
      cleanup()
    },
  })

  async function revalidateAuthorization(): Promise<void> {
    if (cleanedUp || authRevalidationInFlight) return
    authRevalidationInFlight = true
    return runDetachedFromDatabaseExecutionContext(async () => {
      let freshContainer: unknown = null
      try {
        const validationRequest = createAuthRevalidationRequest(req)
        const { ctx: freshCtx } = await resolveRequestContext(validationRequest)
        freshContainer = freshCtx.container
        if (cleanedUp) return
        if (freshCtx.auth?.isApiKey === true) {
          closeConnection()
          return
        }
        const freshTenantId = normalizeId(freshCtx.auth?.tenantId)
        if (!freshTenantId) {
          closeConnection()
          return
        }
        const freshIdentity = await runWithFreshDatabaseExecutionContext(
          {
            kind: 'tenant',
            tenantId: freshTenantId,
            source: 'api',
            operation: 'GET /api/events/stream#revalidate',
          },
          () => resolveConnectionIdentity(freshCtx, validationRequest),
        )
        if (cleanedUp) return
        if (!freshIdentity || !identitiesMatch(authorizedIdentity, freshIdentity)) {
          closeConnection()
          return
        }
        if (connection) connection.identity = freshIdentity
      } catch (error) {
        if (!cleanedUp) {
          logger.warn('SSE authorization revalidation failed', { err: error })
          reportTelemetryError(error, {
            module: 'events',
            code: 'events.stream_auth_revalidation_failed',
          })
          closeConnection()
        }
      } finally {
        await disposeContainer(freshContainer)
        authRevalidationInFlight = false
      }
    })
  }

  function closeConnection(): void {
    if (cleanedUp) return
    const controller = streamController
    cleanup()
    try {
      controller?.close()
    } catch {}
  }

  function cleanup() {
    if (cleanedUp) return
    cleanedUp = true
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    if (authRevalidationTimer) {
      clearInterval(authRevalidationTimer)
      authRevalidationTimer = null
    }
    if (maxAgeTimer) {
      clearTimeout(maxAgeTimer)
      maxAgeTimer = null
    }
    if (connection) {
      connections.delete(connection)
      connection = null
    }
    streamController = null
    // Detach from the request signal so reconnect churn does not accumulate
    // listeners and closures on long-lived AbortSignals.
    req.signal.removeEventListener('abort', onAbort)
  }

  req.signal.addEventListener('abort', onAbort, { once: true })
  if (req.signal.aborted) onAbort()

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}

const sseEventSchema = z.object({
  id: z.string().describe('Event identifier (e.g., example.todo.created)'),
  payload: z.record(z.string(), z.unknown()).describe('Event-specific data'),
  timestamp: z.number().describe('Server timestamp (ms since epoch)'),
  organizationId: z.string().describe('Organization scope'),
})

const streamMethodDoc: OpenApiMethodDoc = {
  summary: 'Subscribe to server events via SSE (DOM Event Bridge)',
  description: 'Server-bounded SSE connection for staff cookie or Bearer authentication that receives server-side events marked with clientBroadcast: true. API-key credentials are not accepted. Events are server-filtered by tenant, organization, recipient user, and recipient role, with periodic canonical authorization revalidation.',
  tags: ['Events'],
  responses: [
    {
      status: 200,
      description: 'Event stream (text/event-stream)',
      mediaType: 'text/event-stream',
      schema: sseEventSchema,
    },
  ],
  errors: [
    { status: 401, description: 'Not authenticated' },
    { status: 429, description: 'Too many active SSE connections' },
    { status: 503, description: 'Configured browser event transport is unavailable' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Staff event stream',
  methods: { GET: streamMethodDoc },
}
