/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { WebhookDeliveryEntity, WebhookEntity } from '../../data/entities'

const mockEmitWebhooksEvent = jest.fn(async () => undefined)
const mockFindOneWithDecryption = jest.fn()
const mockEnqueueFromJob = jest.fn(async () => 'job-retry-1')
const mockReportError = jest.fn()
const mockBuildWebhookHeaders = jest.fn((_msgId: string, _ts: number, _body: string, _secret: string, _prev?: string | null) => ({
  'webhook-id': 'msg-1',
  'webhook-timestamp': '1700000000',
  'webhook-signature': 'v1,sig',
}))
const mockSafeWebhookFetch = jest.fn()

jest.mock('../../events', () => ({
  emitWebhooksEvent: (...args: unknown[]) => mockEmitWebhooksEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('../integration-state', () => ({
  isWebhookIntegrationEnabled: jest.fn(async () => true),
  WEBHOOK_INTEGRATION_DISABLED_MESSAGE: 'disabled',
}))

jest.mock('../queue', () => ({
  enqueueWebhookDelivery: jest.fn(async () => 'job-1'),
  enqueueWebhookDeliveryFromJob: (...args: unknown[]) => mockEnqueueFromJob(...args),
}))

jest.mock('@open-mercato/shared/lib/webhooks', () => ({
  buildWebhookHeaders: (...args: Parameters<typeof mockBuildWebhookHeaders>) => mockBuildWebhookHeaders(...args),
  generateMessageId: jest.fn(() => 'msg-1'),
}))

jest.mock('../url-safety', () => {
  const actual = jest.requireActual('../url-safety')
  return {
    ...actual,
    safeWebhookFetch: (...args: unknown[]) => mockSafeWebhookFetch(...args),
  }
})

import { createCacheService } from '@open-mercato/cache'
import { getCachedActiveWebhooks, setCachedActiveWebhooks } from '../subscription-cache'
import {
  calculateNextRetry,
  MAX_WEBHOOK_RETRY_DELAY_MS,
  processWebhookDeliveryJob,
} from '../delivery'
import { UnsafeWebhookUrlError } from '../url-safety'

const JOB = { deliveryId: 'delivery-1', tenantId: 'tenant-1', organizationId: 'org-1' }
const TEST_CURRENT_SECRET = ['whsec', Buffer.from('delivery-hardening-current-fixture').toString('base64')].join('_')
const TEST_PREVIOUS_SECRET_RECENT = ['whsec', Buffer.from('delivery-hardening-recent-fixture').toString('base64')].join('_')
const TEST_PREVIOUS_SECRET_EXPIRED = ['whsec', Buffer.from('delivery-hardening-expired-fixture').toString('base64')].join('_')

function makeDelivery(overrides: Record<string, unknown> = {}) {
  return {
    id: 'delivery-1',
    webhookId: 'webhook-1',
    eventType: 'sales.order.created',
    messageId: 'msg-1',
    payload: { type: 'sales.order.created', timestamp: new Date().toISOString(), data: { id: 'order-1' } },
    status: 'pending',
    attemptNumber: 0,
    maxAttempts: 5,
    targetUrl: 'https://example.com/hook',
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    enqueuedAt: new Date(),
    lastAttemptAt: null as Date | null,
    deliveredAt: null as Date | null,
    nextRetryAt: null as Date | null,
    durationMs: null as number | null,
    responseStatus: null as number | null,
    responseHeaders: null as Record<string, string> | null,
    responseBody: null as string | null,
    errorMessage: null as string | null,
    ...overrides,
  }
}

function makeWebhook(overrides: Record<string, unknown> = {}) {
  return {
    id: 'webhook-1',
    url: 'https://example.com/hook',
    secret: TEST_CURRENT_SECRET,
    previousSecret: null as string | null,
    previousSecretSetAt: null as Date | null,
    httpMethod: 'POST',
    timeoutMs: 5000,
    customHeaders: null,
    isActive: true,
    consecutiveFailures: 0,
    autoDisableThreshold: 0,
    lastFailureAt: null as Date | null,
    lastSuccessAt: null as Date | null,
    maxRetries: 5,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    ...overrides,
  }
}

describe('delivery hardening (WHK-05, WHK-06, WHK-08, WHK-11, WHK-14, WHK-15)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_WEBHOOKS_SECRET_ROTATION_GRACE_MS
  })

  it('stores attempt duration instead of age since enqueuedAt so retries >25d never overflow int4 (WHK-05)', async () => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    const delivery = makeDelivery({ enqueuedAt: thirtyDaysAgo })
    const webhook = makeWebhook()
    mockFindOneWithDecryption.mockImplementation(async (_em, entity) =>
      entity === WebhookDeliveryEntity ? delivery : webhook,
    )
    mockSafeWebhookFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))
    const em = {
      nativeUpdate: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    const result = await processWebhookDeliveryJob(em, JOB, { scheduleRetries: false })

    expect(result?.status).toBe('delivered')
    expect(delivery.durationMs).not.toBeNull()
    expect(delivery.durationMs!).toBeGreaterThanOrEqual(0)
    expect(delivery.durationMs!).toBeLessThan(10_000)
    // WHK-11: delivery lookup goes through findOneWithDecryption
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      WebhookDeliveryEntity,
      { id: JOB.deliveryId, tenantId: JOB.tenantId, organizationId: JOB.organizationId },
      {},
      { tenantId: JOB.tenantId, organizationId: JOB.organizationId },
    )
  })

  it('flushes delivered state BEFORE emitting webhooks.delivery.succeeded (WHK-05)', async () => {
    const delivery = makeDelivery()
    const webhook = makeWebhook()
    const order: string[] = []
    mockFindOneWithDecryption.mockImplementation(async (_em, entity) =>
      entity === WebhookDeliveryEntity ? delivery : webhook,
    )
    mockSafeWebhookFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))
    mockEmitWebhooksEvent.mockImplementation(async (eventId) => {
      order.push(`emit:${String(eventId)}:status=${delivery.status}`)
    })
    const em = {
      nativeUpdate: jest.fn(async () => 1),
      flush: jest.fn(async () => {
        order.push(`flush:status=${delivery.status}`)
      }),
    } as unknown as EntityManager

    await processWebhookDeliveryJob(em, JOB, { scheduleRetries: false })

    expect(order).toEqual([
      'flush:status=sending',
      'flush:status=delivered',
      'emit:webhooks.delivery.succeeded:status=delivered',
    ])
  })

  it('does not run failure catch block or double-increment attempts if em.flush throws after 2xx (WHK-05)', async () => {
    const delivery = makeDelivery()
    const webhook = makeWebhook()
    mockFindOneWithDecryption.mockImplementation(async (_em, entity) =>
      entity === WebhookDeliveryEntity ? delivery : webhook,
    )
    mockSafeWebhookFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))
    const em = {
      nativeUpdate: jest.fn(async () => 1),
      flush: jest.fn()
        .mockResolvedValueOnce(undefined) // sending state flush
        .mockRejectedValueOnce(new Error('transient db commit error')), // delivered flush
    } as unknown as EntityManager

    await expect(processWebhookDeliveryJob(em, JOB, { scheduleRetries: true })).rejects.toThrow('transient db commit error')

    expect(delivery.attemptNumber).toBe(1)
    expect(webhook.consecutiveFailures).toBe(0)
    expect(mockEnqueueFromJob).not.toHaveBeenCalled()
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalledWith('webhooks.delivery.failed', expect.anything())
    expect(mockEmitWebhooksEvent).not.toHaveBeenCalledWith('webhooks.delivery.succeeded', expect.anything())
  })

  it('dual-signs with previousSecret inside grace window and clears it once expired (WHK-06)', async () => {
    process.env.OM_WEBHOOKS_SECRET_ROTATION_GRACE_MS = String(60 * 60 * 1000) // 1 hour
    const em = {
      nativeUpdate: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    // Inside grace window (10 minutes ago)
    const recentWebhook = makeWebhook({
      previousSecret: TEST_PREVIOUS_SECRET_RECENT,
      previousSecretSetAt: new Date(Date.now() - 10 * 60 * 1000),
    })
    const delivery1 = makeDelivery()
    mockFindOneWithDecryption.mockImplementation(async (_em, entity) =>
      entity === WebhookDeliveryEntity ? delivery1 : recentWebhook,
    )
    mockSafeWebhookFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))

    await processWebhookDeliveryJob(em, JOB, { scheduleRetries: false })
    expect(mockBuildWebhookHeaders).toHaveBeenLastCalledWith(
      'msg-1',
      expect.any(Number),
      expect.any(String),
      recentWebhook.secret,
      TEST_PREVIOUS_SECRET_RECENT,
    )
    expect(recentWebhook.previousSecret).toBe(TEST_PREVIOUS_SECRET_RECENT)

    // Expired past grace window (2 hours ago)
    const expiredWebhook = makeWebhook({
      previousSecret: TEST_PREVIOUS_SECRET_EXPIRED,
      previousSecretSetAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    })
    const delivery2 = makeDelivery()
    mockFindOneWithDecryption.mockImplementation(async (_em, entity) =>
      entity === WebhookDeliveryEntity ? delivery2 : expiredWebhook,
    )
    mockSafeWebhookFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))

    await processWebhookDeliveryJob(em, JOB, { scheduleRetries: false })
    expect(mockBuildWebhookHeaders).toHaveBeenLastCalledWith(
      'msg-1',
      expect.any(Number),
      expect.any(String),
      expiredWebhook.secret,
      null,
    )
    expect(expiredWebhook.previousSecret).toBeNull()
    expect(expiredWebhook.previousSecretSetAt).toBeNull()
  })

  it('caps exponential retry backoff at MAX_WEBHOOK_RETRY_DELAY_MS even at attempt 30 (WHK-08)', () => {
    const nowMs = 1_700_000_000_000
    const retry1 = calculateNextRetry(1, nowMs, () => 0)
    const retry25 = calculateNextRetry(25, nowMs, () => 0)
    const retry30 = calculateNextRetry(30, nowMs, () => 0.999)

    expect(retry1.getTime() - nowMs).toBe(1000)
    expect(retry25.getTime() - nowMs).toBe(MAX_WEBHOOK_RETRY_DELAY_MS)
    expect(retry30.getTime() - nowMs).toBeLessThan(MAX_WEBHOOK_RETRY_DELAY_MS + 1000)
  })

  it('auto-disables webhook and invalidates subscription cache on repeated SSRF safety failures (WHK-14)', async () => {
    const cache = createCacheService({ strategy: 'memory' })
    await setCachedActiveWebhooks(
      cache,
      'tenant-1',
      'org-1',
      [{ id: 'webhook-1', tenantId: 'tenant-1', organizationId: 'org-1', subscribedEvents: ['*'] }],
      60_000,
    )
    const delivery = makeDelivery()
    const webhook = makeWebhook({ consecutiveFailures: 2, autoDisableThreshold: 3 })
    mockFindOneWithDecryption.mockImplementation(async (_em, entity) =>
      entity === WebhookDeliveryEntity ? delivery : webhook,
    )
    mockSafeWebhookFetch.mockRejectedValueOnce(new UnsafeWebhookUrlError('private_ip_resolved', 'private ip'))
    const em = {
      nativeUpdate: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    const result = await processWebhookDeliveryJob(em, JOB, { scheduleRetries: false, resolver: () => cache })

    expect(result?.status).toBe('failed')
    expect(webhook.consecutiveFailures).toBe(3)
    expect(webhook.isActive).toBe(false)
    expect(mockEmitWebhooksEvent).toHaveBeenCalledWith(
      'webhooks.webhook.disabled',
      expect.objectContaining({ webhookId: 'webhook-1', consecutiveFailures: 3 }),
    )
    expect(await getCachedActiveWebhooks(cache, 'tenant-1', 'org-1')).toBeNull()
  })

  it('reports telemetry when retry scheduling fails after a retryable HTTP error (WHK-15)', async () => {
    const delivery = makeDelivery()
    const webhook = makeWebhook()
    mockFindOneWithDecryption.mockImplementation(async (_em, entity) =>
      entity === WebhookDeliveryEntity ? delivery : webhook,
    )
    mockSafeWebhookFetch.mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    const queueError = new Error('redis cluster down')
    mockEnqueueFromJob.mockRejectedValueOnce(queueError)
    const em = {
      nativeUpdate: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    } as unknown as EntityManager

    const result = await processWebhookDeliveryJob(em, JOB, { scheduleRetries: true })

    expect(result?.status).toBe('failed')
    expect(delivery.errorMessage).toContain('redis cluster down')
    expect(mockReportError).toHaveBeenCalledWith(
      queueError,
      expect.objectContaining({
        module: 'webhooks',
        code: 'webhooks.retry_schedule_failed',
        attributes: { webhookId: 'webhook-1', deliveryId: 'delivery-1' },
      }),
    )
  })
})
