import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMockInboundUrl,
  cleanupWebhooksUser,
  createWebhookFixture,
  deleteWebhookIfExists,
  mockInboundAuthHeaders,
  mockInboundInvalidAuthHeaders,
  provisionWebhooksUser,
  sendTestDelivery,
  type ProvisionedWebhooksUser,
} from './helpers/fixtures'

export const integrationMeta = {
  description:
    'Webhooks browser SSE events omit eventType, errorMessage, responseStatus, sourceKey, and handlerId for staff without webhooks.view (#14673)',
  dependsOnModules: ['webhooks', 'events'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EVENTS_STREAM_PATH = '/api/events/stream'
const POSTGRES_BRIDGE_CHANNEL = 'om_event_bridge'

type SseEventFrame = {
  raw: string
  id?: string
  payload?: Record<string, unknown>
  timestamp?: number
  organizationId?: string
}

type StaffEventStream = {
  events: SseEventFrame[]
  close: () => Promise<void>
}

async function openStaffEventStream(token: string): Promise<StaffEventStream> {
  const controller = new AbortController()
  const response = await fetch(new URL(EVENTS_STREAM_PATH, BASE_URL).toString(), {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    },
    signal: controller.signal,
  })
  const reader = response.body?.getReader() ?? null
  let pump: Promise<void> = Promise.resolve()

  const close = async () => {
    controller.abort()
    await reader?.cancel().catch(() => undefined)
    await pump
  }

  try {
    expect(response.status, 'authenticated staff user can open /api/events/stream').toBe(200)
    expect(response.headers.get('content-type') ?? '').toContain('text/event-stream')
    expect(reader, 'SSE stream provides a readable body').toBeTruthy()

    const events: SseEventFrame[] = []
    let connected = false
    const decoder = new TextDecoder()

    pump = (async () => {
      let buffer = ''
      for (;;) {
        const { value, done } = await reader!.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''
        for (const frame of frames) {
          if (frame.split('\n').some((line) => line.startsWith(': connected'))) connected = true
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice(6))
            .join('\n')
          if (!data || data === ':heartbeat') continue
          try {
            const parsed = JSON.parse(data) as Omit<SseEventFrame, 'raw'>
            events.push({ ...parsed, raw: data })
          } catch {
            continue
          }
        }
      }
    })().catch(() => undefined)

    await expect
      .poll(() => connected, { timeout: 15_000, message: 'staff SSE stream flushes its connected comment' })
      .toBe(true)

    return { events, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function publishBridgeEnvelope(event: string, payload: Record<string, unknown>): Promise<void> {
  const options = {
    ...(typeof payload.tenantId === 'string' ? { tenantId: payload.tenantId } : {}),
    ...(typeof payload.organizationId === 'string' ? { organizationId: payload.organizationId } : {}),
  }
  const envelope = JSON.stringify({
    event,
    payload,
    ...(Object.keys(options).length > 0 ? { options } : {}),
    originPid: process.pid,
    originInstanceId: `tc-webhook-14673-${randomUUID()}`,
  })
  await withClient(async (client) => {
    await client.query('SELECT pg_notify($1, $2)', [POSTGRES_BRIDGE_CHANNEL, envelope])
  })
}

test('TC-WEBHOOK-14673: staff SSE stream omits webhook event types, error messages, and handler details', async ({
  request,
}) => {
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(adminToken)

  let observer: ProvisionedWebhooksUser | null = null
  let stream: StaffEventStream | null = null
  let okWebhookId: string | null = null
  let failWebhookId: string | null = null

  try {
    observer = await provisionWebhooksUser(request, adminToken, {
      tenantId,
      organizationId,
      features: [],
      slug: 'sse-observer',
    })

    const forbiddenList = await apiRequest(request, 'GET', '/api/webhooks', { token: observer.token })
    expect(forbiddenList.status(), 'staff without webhooks.view cannot list webhooks').toBe(403)

    stream = await openStaffEventStream(observer.token)

    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    const okEventType = `webhooks.test.sse_ok_${stamp}`
    const okWebhook = await createWebhookFixture(request, adminToken, {
      name: `SSE Projection OK ${stamp}`,
      url: buildMockInboundUrl(),
      customHeaders: mockInboundAuthHeaders(),
    })
    okWebhookId = okWebhook.id

    const okDelivery = await sendTestDelivery(request, adminToken, okWebhook.id, {
      eventType: okEventType,
    })
    expect(okDelivery.delivery.status).toBe('delivered')

    let succeededFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          succeededFrame = stream?.events.find(
            (event) =>
              event.id === 'webhooks.delivery.succeeded' && event.payload?.deliveryId === okDelivery.delivery.id,
          )
          return Boolean(succeededFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected webhooks.delivery.succeeded event',
        },
      )
      .toBe(true)

    expect(succeededFrame!.payload).toEqual({
      deliveryId: okDelivery.delivery.id,
      webhookId: okWebhook.id,
      organizationId,
      tenantId,
    })
    expect(succeededFrame!.payload).not.toHaveProperty('eventType')
    expect(succeededFrame!.raw).not.toContain(okEventType)

    // Non-retryable HTTP 401 from mock_inbound with invalid auth emits both
    // webhooks.delivery.exhausted (with errorMessage) and webhooks.delivery.failed (with responseStatus).
    const failEventType = `webhooks.test.sse_fail_${stamp}`
    const failWebhook = await createWebhookFixture(request, adminToken, {
      name: `SSE Projection Fail ${stamp}`,
      url: buildMockInboundUrl(),
      customHeaders: mockInboundInvalidAuthHeaders(),
      maxRetries: 1,
    })
    failWebhookId = failWebhook.id

    const failDelivery = await sendTestDelivery(request, adminToken, failWebhook.id, {
      eventType: failEventType,
    })
    expect(failDelivery.delivery.status).toBe('expired')

    let failedFrame: SseEventFrame | undefined
    let exhaustedFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          failedFrame = stream?.events.find(
            (event) =>
              event.id === 'webhooks.delivery.failed' && event.payload?.deliveryId === failDelivery.delivery.id,
          )
          exhaustedFrame = stream?.events.find(
            (event) =>
              event.id === 'webhooks.delivery.exhausted' && event.payload?.deliveryId === failDelivery.delivery.id,
          )
          return Boolean(failedFrame && exhaustedFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected webhooks.delivery.failed and webhooks.delivery.exhausted events',
        },
      )
      .toBe(true)

    for (const frame of [failedFrame!, exhaustedFrame!]) {
      expect(frame.payload).toEqual({
        deliveryId: failDelivery.delivery.id,
        webhookId: failWebhook.id,
        organizationId,
        tenantId,
      })
      expect(frame.payload).not.toHaveProperty('eventType')
      expect(frame.payload).not.toHaveProperty('errorMessage')
      expect(frame.payload).not.toHaveProperty('responseStatus')
      expect(frame.payload).not.toHaveProperty('willRetry')
      expect(frame.raw).not.toContain(failEventType)
      expect(frame.raw).not.toContain('HTTP 401')
    }

    // Verify network-error delivery failure and inbound.handler_failed error text projection over the live SSE bridge.
    const syntheticDeliveryId = randomUUID()
    const syntheticWebhookId = randomUUID()
    const networkErrorText = `connect ECONNREFUSED 10.24.0.8:8443 internal-${stamp}`
    await publishBridgeEnvelope('webhooks.delivery.failed', {
      deliveryId: syntheticDeliveryId,
      webhookId: syntheticWebhookId,
      eventType: `sales.order.secret_${stamp}`,
      errorMessage: networkErrorText,
      durationMs: 91,
      organizationId,
      tenantId,
      willRetry: true,
    })

    let syntheticFailedFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          syntheticFailedFrame = stream?.events.find(
            (event) => event.id === 'webhooks.delivery.failed' && event.payload?.deliveryId === syntheticDeliveryId,
          )
          return Boolean(syntheticFailedFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected network-error webhooks.delivery.failed event',
        },
      )
      .toBe(true)

    expect(syntheticFailedFrame!.payload).toEqual({
      deliveryId: syntheticDeliveryId,
      webhookId: syntheticWebhookId,
      organizationId,
      tenantId,
    })
    expect(syntheticFailedFrame!.raw).not.toContain(networkErrorText)
    expect(syntheticFailedFrame!.raw).not.toContain(`sales.order.secret_${stamp}`)

    const syntheticIngestionId = randomUUID()
    const inboundErrorText = `Handler failed connecting to internal-db-${stamp}:5432`
    const inboundSourceKey = `stripe_internal_${stamp}`
    const inboundHandlerId = `billing:reconcile_${stamp}`
    await publishBridgeEnvelope('webhooks.inbound.handler_failed', {
      ingestionId: syntheticIngestionId,
      sourceKey: inboundSourceKey,
      eventType: `payment.secret_${stamp}`,
      handlerId: inboundHandlerId,
      errorMessage: inboundErrorText,
      tenantId,
      organizationId,
    })

    let inboundFailedFrame: SseEventFrame | undefined
    await expect
      .poll(
        () => {
          inboundFailedFrame = stream?.events.find(
            (event) =>
              event.id === 'webhooks.inbound.handler_failed' && event.payload?.ingestionId === syntheticIngestionId,
          )
          return Boolean(inboundFailedFrame)
        },
        {
          timeout: 15_000,
          message: 'staff SSE stream receives projected webhooks.inbound.handler_failed event',
        },
      )
      .toBe(true)

    expect(inboundFailedFrame!.payload).toEqual({
      ingestionId: syntheticIngestionId,
      organizationId,
      tenantId,
    })
    expect(inboundFailedFrame!.payload).not.toHaveProperty('errorMessage')
    expect(inboundFailedFrame!.payload).not.toHaveProperty('sourceKey')
    expect(inboundFailedFrame!.payload).not.toHaveProperty('eventType')
    expect(inboundFailedFrame!.payload).not.toHaveProperty('handlerId')
    expect(inboundFailedFrame!.raw).not.toContain(inboundErrorText)
    expect(inboundFailedFrame!.raw).not.toContain(inboundSourceKey)
    expect(inboundFailedFrame!.raw).not.toContain(inboundHandlerId)
    expect(inboundFailedFrame!.raw).not.toContain(`payment.secret_${stamp}`)
  } finally {
    if (stream) await stream.close()
    await deleteWebhookIfExists(request, adminToken, okWebhookId)
    await deleteWebhookIfExists(request, adminToken, failWebhookId)
    await cleanupWebhooksUser(request, adminToken, observer)
  }
})
