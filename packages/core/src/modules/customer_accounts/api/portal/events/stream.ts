/**
 * Portal SSE Event Stream — Portal Event Bridge
 *
 * Server-Sent Events endpoint that bridges server-side events to the customer portal.
 * Only events with `portalBroadcast: true` in their EventDefinition are sent.
 * Events are scoped to the authenticated customer's tenant and organization, and delivered only to the
 * recipients their payload names unless the definition declares `portalAudience: 'organization'`.
 * The fields that name recipients only route the event and are not part of the delivered payload.
 *
 * Uses customer JWT auth (cookie or Bearer token) instead of staff auth.
 * The customer session is re-checked periodically and every connection has a
 * bounded, jittered lifetime, so revoked sessions stop receiving events.
 *
 * Client consumer: `packages/ui/src/portal/hooks/usePortalEventBridge.ts`
 */

import { NextResponse } from 'next/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isBroadcastEvent,
  isOrganizationWidePortalEvent,
  isPortalBroadcastEvent,
  isPrivateCrossProcessBroadcastEvent,
} from '@open-mercato/shared/modules/events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveSseConnectionBounds } from '@open-mercato/shared/lib/sse/connectionBounds'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { getCustomerAuthFromRequest, type CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

const logger = createLogger('customer_accounts').child({ component: 'portal-event-stream' })

const HEARTBEAT_INTERVAL_MS = 30_000
const MAX_PAYLOAD_BYTES = 4096
const RECIPIENT_ROUTING_FIELDS: ReadonlySet<string> = new Set([
  'recipientUserId',
  'recipientUserIds',
  'portalRecipientUserIds',
  'recipientRoleId',
  'recipientRoleIds',
])
const PORTAL_EVENT_REQUIRED_FEATURES = new Map([
  ['warranty_claims.claim.portal_status_changed', 'portal.warranty_claims.view'],
  ['warranty_claims.claim.comment_added', 'portal.warranty_claims.view'],
])

type PortalSseIdentity = {
  tenantId: string
  organizationId: string
  customerUserId: string
  sessionId: string
}

type TrustedEmitScope = {
  tenantId?: string | null
  organizationId?: string | null
  organizationIds?: readonly string[] | null
}

type PortalSseConnection = {
  tenantId: string
  organizationId: string
  customerUserId: string
  resolvedFeatures: readonly string[]
  send: (data: string) => void
  close: () => void
}

function toIdentity(auth: CustomerAuthContext): PortalSseIdentity {
  return {
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    customerUserId: auth.sub,
    sessionId: auth.sid,
  }
}

function identitiesMatch(left: PortalSseIdentity, right: PortalSseIdentity): boolean {
  return left.tenantId === right.tenantId
    && left.organizationId === right.organizationId
    && left.customerUserId === right.customerUserId
    && left.sessionId === right.sessionId
}

function createAuthRevalidationRequest(req: Request): Request {
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
  })
}

type PortalAudience = {
  tenantId: string | null
  organizationScopes: string[]
  recipientUserScopes: string[]
}

function normalizeAudience(data: Record<string, unknown>): PortalAudience {
  const tenantId = typeof data.tenantId === 'string' ? data.tenantId : null
  const organizationScopes = new Set<string>()
  if (typeof data.organizationId === 'string' && data.organizationId.trim().length > 0) {
    organizationScopes.add(data.organizationId.trim())
  }
  if (Array.isArray(data.organizationIds)) {
    for (const orgId of data.organizationIds) {
      if (typeof orgId === 'string' && orgId.trim().length > 0) {
        organizationScopes.add(orgId.trim())
      }
    }
  }

  const recipientUserScopes = new Set<string>()
  if (typeof data.recipientUserId === 'string' && data.recipientUserId.trim().length > 0) {
    recipientUserScopes.add(data.recipientUserId.trim())
  }
  for (const recipients of [data.recipientUserIds, data.portalRecipientUserIds]) {
    if (!Array.isArray(recipients)) continue
    for (const userId of recipients) {
      if (typeof userId === 'string' && userId.trim().length > 0) {
        recipientUserScopes.add(userId.trim())
      }
    }
  }

  return {
    tenantId,
    organizationScopes: Array.from(organizationScopes),
    recipientUserScopes: Array.from(recipientUserScopes),
  }
}

function withoutRecipientRouting(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([field]) => !RECIPIENT_ROUTING_FIELDS.has(field)))
}

function trustedOrganizationScopes(options?: TrustedEmitScope): string[] {
  const scopes = new Set<string>()
  if (typeof options?.organizationId === 'string' && options.organizationId.trim().length > 0) {
    scopes.add(options.organizationId.trim())
  }
  for (const organizationId of options?.organizationIds ?? []) {
    if (typeof organizationId === 'string' && organizationId.trim().length > 0) scopes.add(organizationId.trim())
  }
  return Array.from(scopes)
}

/**
 * Trusted emit options (the module boundary, a tenant-managed workflow adapter, or
 * the cross-process bus) are authoritative, as on the backoffice stream. A payload
 * naming another tenant, or an organization outside the trusted set, is dropped; a
 * payload without organizations is limited to the trusted set instead of reaching
 * every organization of the tenant.
 */
function applyTrustedScope(audience: PortalAudience, options?: TrustedEmitScope): PortalAudience | null {
  const trustedTenantId = typeof options?.tenantId === 'string' ? options.tenantId.trim() : ''
  if (!trustedTenantId) return audience
  if (audience.tenantId && audience.tenantId.trim() !== trustedTenantId) return null
  const trustedOrganizations = trustedOrganizationScopes(options)
  const scoped = { ...audience, tenantId: trustedTenantId }
  if (trustedOrganizations.length === 0) return scoped
  if (audience.organizationScopes.length === 0) return { ...scoped, organizationScopes: trustedOrganizations }
  const withinTrusted = audience.organizationScopes.every((organizationId) => trustedOrganizations.includes(organizationId))
  return withinTrusted ? scoped : null
}

function matchesAudience(conn: PortalSseConnection, audience: PortalAudience): boolean {
  if (!audience.tenantId) return false
  if (conn.tenantId !== audience.tenantId) return false
  if (audience.organizationScopes.length > 0) {
    if (!audience.organizationScopes.includes(conn.organizationId)) return false
  }
  if (audience.recipientUserScopes.length > 0 && !audience.recipientUserScopes.includes(conn.customerUserId)) {
    return false
  }
  return true
}

const portalConnections = new Set<PortalSseConnection>()
const reportedUnaddressedEvents = new Set<string>()

/** An empty list is an answer: the emitter looked for recipients and found none. */
function listsRecipients(data: Record<string, unknown>): boolean {
  return Array.isArray(data.recipientUserIds) || Array.isArray(data.portalRecipientUserIds)
}

function warnUnaddressedEvent(eventName: string): void {
  if (reportedUnaddressedEvents.has(eventName)) return
  reportedUnaddressedEvents.add(eventName)
  logger.warn('Portal event dropped because its payload names no recipient', { eventName })
}

let portalTapRegistered = false
let portalTapPromise: Promise<void> | null = null
let portalTransportStateSubscribed = false

function isExplicitBrowserTransportConfigured(): boolean {
  return Boolean(process.env.OM_BROWSER_EVENT_TRANSPORT?.trim())
}

function closeAllPortalConnections(): void {
  for (const conn of Array.from(portalConnections)) {
    conn.close()
  }
}

async function broadcastPortalEvent(
  eventName: string,
  payload: Record<string, unknown>,
  options?: TrustedEmitScope,
): Promise<void> {
  if (!eventName || portalConnections.size === 0) return
  if (!isPortalBroadcastEvent(eventName) || isPrivateCrossProcessBroadcastEvent(eventName)) return

  const data = payload ?? {}
  const audience = applyTrustedScope(normalizeAudience(data), options)
  if (!audience) return
  const requiredFeature = PORTAL_EVENT_REQUIRED_FEATURES.get(eventName)
  if (audience.recipientUserScopes.length === 0 && (requiredFeature || !isOrganizationWidePortalEvent(eventName))) {
    if (!isBroadcastEvent(eventName) && !listsRecipients(data)) warnUnaddressedEvent(eventName)
    return
  }
  const organizationId = audience.organizationScopes[0] ?? ''

  let ssePayload = JSON.stringify({
    id: eventName,
    payload: withoutRecipientRouting(data),
    timestamp: Date.now(),
    organizationId,
  })

  if (new TextEncoder().encode(ssePayload).length > MAX_PAYLOAD_BYTES) {
    const entityRef: Record<string, unknown> = { truncated: true }
    if (typeof data.id === 'string' && data.id.trim().length > 0) entityRef.id = data.id.trim()
    if (typeof data.entityId === 'string' && data.entityId.trim().length > 0) entityRef.entityId = data.entityId.trim()
    if (typeof data.entityType === 'string' && data.entityType.trim().length > 0) entityRef.entityType = data.entityType.trim()
    ssePayload = JSON.stringify({
      id: eventName,
      payload: entityRef,
      timestamp: Date.now(),
      organizationId,
    })
    if (new TextEncoder().encode(ssePayload).length > MAX_PAYLOAD_BYTES) {
      return
    }
  }

  for (const conn of portalConnections) {
    if (!matchesAudience(conn, audience)) continue
    if (requiredFeature && !authorizeFeatures([requiredFeature], { grantedFeatures: conn.resolvedFeatures })) continue
    try {
      conn.send(ssePayload)
    } catch {
      // Connection may have been closed
    }
  }
}

function ensurePortalTap(): Promise<void> {
  if (portalTapRegistered && portalTapPromise) return portalTapPromise
  portalTapRegistered = true

  // Dynamically import to avoid circular dependency — the events bus
  // registers a global tap that fires for every emitted event.
  portalTapPromise = import('@open-mercato/events/bus').then(async ({
    registerGlobalEventTap,
    registerCrossProcessEventListener,
    CROSS_PROCESS_EVENT_INSTANCE_ID,
  }) => {
    registerGlobalEventTap(async (eventName, payload, options) => {
      await broadcastPortalEvent(eventName, (payload ?? {}) as Record<string, unknown>, options)
    })

    registerCrossProcessEventListener(async (envelope) => {
      if (envelope.originInstanceId === CROSS_PROCESS_EVENT_INSTANCE_ID) return
      await broadcastPortalEvent(
        envelope.event,
        (envelope.payload ?? {}) as Record<string, unknown>,
        envelope.options,
      )
    }, { lane: 'browser' })

    if (!portalTransportStateSubscribed) {
      portalTransportStateSubscribed = true
      try {
        const { onBrowserEventTransportStateChange } = await import('@open-mercato/events/transport')
        onBrowserEventTransportStateChange((state) => {
          if (state === 'unavailable') closeAllPortalConnections()
        })
      } catch {
        portalTransportStateSubscribed = false
      }
    }
  }).catch(() => {
    // Silently ignore if events package is not available
    portalTapRegistered = false
    portalTapPromise = null
  })
  return portalTapPromise
}

export async function GET(req: Request): Promise<Response> {
  const auth = await getCustomerAuthFromRequest(req, { throwOnPortalUnavailable: true })
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 })
  }
  const authorizedIdentity = toIdentity(auth)
  const { authRevalidationIntervalMs, connectionMaxAgeMs } = resolveSseConnectionBounds()

  const tapReady = ensurePortalTap()
  let browserTransportCheck: (() => boolean) | null = null

  if (isExplicitBrowserTransportConfigured()) {
    await tapReady
    try {
      const [{ waitForBrowserEventTransportReady }, { getBrowserEventTransportState }] = await Promise.all([
        import('@open-mercato/events/bridge'),
        import('@open-mercato/events/transport'),
      ])
      if (await waitForBrowserEventTransportReady() && getBrowserEventTransportState() === 'ready') {
        browserTransportCheck = () => getBrowserEventTransportState() === 'ready'
      }
    } catch {
      const code = 'customer_accounts.browser_transport_unavailable'
      reportTelemetryError(new Error('Portal browser event transport readiness check failed'), {
        module: 'customer_accounts',
        code,
      })
    }
    if (!browserTransportCheck) {
      const { t } = await resolveTranslations()
      return new Response(t('customer_accounts.events.transportUnavailable'), {
        status: 503,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': '2',
        },
      })
    }
  }

  const encoder = new TextEncoder()
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let authRevalidationTimer: ReturnType<typeof setInterval> | null = null
  let maxAgeTimer: ReturnType<typeof setTimeout> | null = null
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  let connection: PortalSseConnection | null = null
  let authRevalidationInFlight = false
  let cleanedUp = false
  const onAbort = () => closeConnection()

  const stream = new ReadableStream<Uint8Array>({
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
        tenantId: authorizedIdentity.tenantId,
        organizationId: authorizedIdentity.organizationId,
        customerUserId: authorizedIdentity.customerUserId,
        resolvedFeatures: auth.resolvedFeatures,
        send,
        close: closeConnection,
      }
      portalConnections.add(connection)
      if (browserTransportCheck && !browserTransportCheck()) {
        closeConnection()
        return
      }

      // Flush an initial comment so the runtime sends the response headers and
      // first body byte immediately, firing the browser EventSource `open`
      // event without waiting for the first heartbeat (30s) or matching event.
      // Comment lines (`:` prefix) are ignored by EventSource message parsing.
      controller.enqueue(encoder.encode(': connected\n\n'))

      heartbeatTimer = setInterval(() => {
        try {
          streamController?.enqueue(encoder.encode(':heartbeat\n\n'))
        } catch {
          closeConnection()
        }
      }, HEARTBEAT_INTERVAL_MS)

      authRevalidationTimer = setInterval(() => {
        void revalidateAuthorization()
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
    try {
      const freshAuth = await getCustomerAuthFromRequest(createAuthRevalidationRequest(req))
      if (cleanedUp) return
      if (!freshAuth || !identitiesMatch(authorizedIdentity, toIdentity(freshAuth))) {
        closeConnection()
      } else if (connection) {
        connection.resolvedFeatures = freshAuth.resolvedFeatures
      }
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, {
        module: 'customer_accounts',
        code: 'customer_accounts.portal_sse_revalidation_failed',
      })
      closeConnection()
    } finally {
      authRevalidationInFlight = false
    }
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
      portalConnections.delete(connection)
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

const methodDoc: OpenApiMethodDoc = {
  summary: 'Subscribe to portal events via SSE (Portal Event Bridge)',
  description: 'Server-bounded SSE connection that receives server-side events marked with portalBroadcast: true. Events are filtered by the customer\'s tenant, organization, recipient user audience, and applicable feature permissions. An event that names no recipient is dropped unless its definition declares an organization-wide portal audience. The customer session is revalidated periodically and the connection is closed once the session is no longer valid or its bounded lifetime ends; clients must reconnect.',
  tags: ['Customer Portal'],
  responses: [
    {
      status: 200,
      description: 'Event stream (text/event-stream)',
    },
  ],
  errors: [
    { status: 401, description: 'Not authenticated' },
    { status: 503, description: 'Configured browser event transport is unavailable' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Portal event stream',
  methods: { GET: methodDoc },
}
