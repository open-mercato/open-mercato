/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import {
  buildWebhookHeaders,
  verifyWebhookSignature,
  type WebhookHandlerPayload,
} from '@open-mercato/shared/lib/webhooks'
import {
  InboundEndpointConfigEntity,
  WebhookInboundReceiptEntity,
  WebhookIngestionEntity,
} from '../../../../data/entities'
import {
  clearWebhookHandlers,
  clearWebhookSources,
  registerWebhookHandler,
  registerWebhookSource,
} from '../../../../lib/inbound-registry'
import { getInboundDispatchQueue } from '../../../../lib/queue'

const mockResolve = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: mockResolve })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
}))

import { POST } from '../route'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const SOURCE_KEY = 'pg_fail_open_source'
const SIGNING_SECRET = `whsec_${Buffer.from('pg-inbound-fail-open-integration-secret').toString('base64')}`
const WRONG_SECRET = `whsec_${Buffer.from('wrong-signing-secret-for-negative-test').toString('base64')}`

async function waitFor<T>(
  probe: () => Promise<T | null | undefined>,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value !== null && value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('[internal] Timed out waiting for inbound webhook dispatch to complete')
}

describeWithPostgres('inbound webhook receiver against PostgreSQL during limiter outage', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined
  let previousQueueStrategy: string | undefined

  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const handledDeliveries: WebhookHandlerPayload[] = []
  const emittedEvents: Array<{ event: string; payload: unknown }> = []
  const reportedErrors: Array<{ error: unknown; context?: unknown }> = []
  let activeLimiter: RateLimiterService | null = null

  beforeAll(async () => {
    previousQueueStrategy = process.env.QUEUE_STRATEGY
    process.env.QUEUE_STRATEGY = 'local'

    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'webhooks', POSTGRES_USER: 'webhooks', POSTGRES_PASSWORD: 'webhooks' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [InboundEndpointConfigEntity, WebhookInboundReceiptEntity, WebhookIngestionEntity],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'webhooks',
      user: 'webhooks',
      password: 'webhooks',
    })
    await orm.schema.create()

    const seedEm = orm.em.fork()
    seedEm.persist(seedEm.create(InboundEndpointConfigEntity, {
      sourceKey: SOURCE_KEY,
      isActive: true,
      tenantId,
      organizationId,
    }))
    await seedEm.flush()

    setGlobalEventBus({
      emit: async (event, payload) => {
        emittedEvents.push({ event, payload })
      },
    })

    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      reportError: (error, context) => {
        reportedErrors.push({ error, context })
      },
    })
  }, 120_000)

  afterAll(async () => {
    clearWebhookSources()
    clearWebhookHandlers()
    resetTelemetryRuntime()
    await activeLimiter?.destroy()
    activeLimiter = null
    if (orm) {
      await getInboundDispatchQueue().close()
    }
    if (previousQueueStrategy === undefined) {
      delete process.env.QUEUE_STRATEGY
    } else {
      process.env.QUEUE_STRATEGY = previousQueueStrategy
    }
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  beforeEach(async () => {
    const activeOrm = orm
    if (!activeOrm) throw new Error('[internal] PostgreSQL test ORM unavailable')

    clearWebhookSources()
    clearWebhookHandlers()
    handledDeliveries.length = 0
    emittedEvents.length = 0
    reportedErrors.length = 0
    await activeOrm.em.fork().nativeDelete(WebhookInboundReceiptEntity, {})
    await activeOrm.em.fork().nativeDelete(WebhookIngestionEntity, {})

    await activeLimiter?.destroy()
    activeLimiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'pg-webhooks-test',
      trustProxyDepth: 0,
    })

    registerWebhookSource({
      key: SOURCE_KEY,
      label: 'PG Fail-Open Test Source',
      verifier: async (request, credentials) => {
        const secret = credentials.webhookSigningSecret
        if (!secret) return false
        return verifyWebhookSignature(
          request.headers['webhook-id'],
          request.headers['webhook-timestamp'],
          request.body,
          request.headers['webhook-signature'],
          [secret],
        ).valid
      },
      eventTypeExtractor: (body) => String((body as { type?: string }).type ?? ''),
      messageIdExtractor: (body) => String((body as { id?: string }).id ?? ''),
    })

    registerWebhookHandler({
      meta: { source: SOURCE_KEY, event: 'order.paid', id: 'pg_test:order_paid' },
      handler: async () => ({
        default: async (payload) => {
          handledDeliveries.push(payload)
        },
      }),
    })

    mockResolve.mockImplementation((key: string) => {
      if (key === 'em') return activeOrm.em.fork({ clear: true })
      if (key === 'rateLimiterService') return activeLimiter
      if (key === 'integrationCredentialsService') {
        return {
          resolve: async (integrationId: string, scope: { tenantId: string; organizationId: string }) => {
            if (
              integrationId === `webhook_source_${SOURCE_KEY}`
              && scope.tenantId === tenantId
              && scope.organizationId === organizationId
            ) {
              return { webhookSigningSecret: SIGNING_SECRET }
            }
            return null
          },
        }
      }
      throw new Error(`[internal] unexpected resolve(${key})`)
    })
  })

  function buildSignedRequest(options: {
    messageId: string
    secret?: string
    timestampSeconds?: number
    payload?: Record<string, unknown>
    extraHeaders?: Record<string, string>
  }): Request {
    const body = JSON.stringify(options.payload ?? {
      id: options.messageId,
      type: 'order.paid',
      amount: 4200,
    })
    const timestampSeconds = options.timestampSeconds ?? Math.floor(Date.now() / 1000)
    const headers = buildWebhookHeaders(
      options.messageId,
      timestampSeconds,
      body,
      options.secret ?? SIGNING_SECRET,
    )
    return new Request(`http://localhost/api/webhooks/inbound/${SOURCE_KEY}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
        ...(options.extraHeaders ?? {}),
      },
      body,
    })
  }

  it('accepts an authorized delivery once and deduplicates replay during a controlled limiter outage', async () => {
    const activeOrm = orm
    if (!activeOrm || !activeLimiter) throw new Error('[internal] Test harness unavailable')

    const limiterFailure = new Error('controlled redis limiter outage')
    const consumeSpy = jest.spyOn(activeLimiter, 'consume').mockRejectedValue(limiterFailure)

    const messageId = `evt_${randomUUID()}`
    const firstResponse = await POST(
      buildSignedRequest({ messageId }),
      { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
    )
    expect(firstResponse.status).toBe(200)
    await expect(firstResponse.json()).resolves.toEqual({ ok: true })

    const processedIngestion = await waitFor(async () => {
      const row = await activeOrm.em.fork({ clear: true }).findOne(WebhookIngestionEntity, {
        sourceKey: SOURCE_KEY,
        externalMessageId: messageId,
        tenantId,
        organizationId,
      })
      return row?.status === 'processed' ? row : null
    })

    expect(processedIngestion).toMatchObject({
      sourceKey: SOURCE_KEY,
      eventType: 'order.paid',
      externalMessageId: messageId,
      status: 'processed',
      handlerCount: 1,
      tenantId,
      organizationId,
    })
    expect(handledDeliveries).toHaveLength(1)
    expect(handledDeliveries[0]).toMatchObject({
      sourceKey: SOURCE_KEY,
      eventType: 'order.paid',
      tenantId,
      organizationId,
      data: { id: messageId, type: 'order.paid', amount: 4200 },
    })

    const replayResponse = await POST(
      buildSignedRequest({ messageId }),
      { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
    )
    expect(replayResponse.status).toBe(200)
    await expect(replayResponse.json()).resolves.toEqual({ ok: true, duplicate: true })

    const verifyEm = activeOrm.em.fork({ clear: true })
    const receipts = await verifyEm.find(WebhookInboundReceiptEntity, { endpointId: SOURCE_KEY })
    const ingestions = await verifyEm.find(WebhookIngestionEntity, { sourceKey: SOURCE_KEY })
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      endpointId: SOURCE_KEY,
      messageId,
      tenantId,
      organizationId,
      dispatchQueued: true,
      receivedEventPublished: true,
    })
    expect(ingestions).toHaveLength(1)
    expect(handledDeliveries).toHaveLength(1)
    expect(emittedEvents.filter((entry) => entry.event === 'webhooks.inbound.received')).toHaveLength(1)
    expect(emittedEvents.filter((entry) => entry.event === 'webhooks.inbound.processed')).toHaveLength(1)
    expect(consumeSpy).toHaveBeenCalledTimes(2)
    expect(reportedErrors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        error: limiterFailure,
        context: expect.objectContaining({
          module: 'webhooks',
          code: 'webhooks.inbound_rate_limit_failed',
          attributes: { endpointId: SOURCE_KEY },
        }),
      }),
    ]))
  }, 30_000)

  it('still rejects invalid signatures, stale timestamps, and oversized bodies with zero delivery side effects during a controlled limiter outage', async () => {
    const activeOrm = orm
    if (!activeOrm || !activeLimiter) throw new Error('[internal] Test harness unavailable')

    const limiterFailure = new Error('controlled redis limiter outage')
    jest.spyOn(activeLimiter, 'consume').mockRejectedValue(limiterFailure)

    const badSignatureResponse = await POST(
      buildSignedRequest({ messageId: `evt_bad_sig_${randomUUID()}`, secret: WRONG_SECRET }),
      { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
    )
    expect(badSignatureResponse.status).toBe(401)
    await expect(badSignatureResponse.json()).resolves.toEqual({ error: 'Signature verification failed' })

    const staleTimestampResponse = await POST(
      buildSignedRequest({
        messageId: `evt_stale_${randomUUID()}`,
        timestampSeconds: Math.floor(Date.now() / 1000) - 10 * 60,
      }),
      { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
    )
    expect(staleTimestampResponse.status).toBe(400)
    await expect(staleTimestampResponse.json()).resolves.toEqual({
      error: 'Webhook timestamp is outside the allowed replay window',
    })

    const oversizedResponse = await POST(
      buildSignedRequest({
        messageId: `evt_oversized_${randomUUID()}`,
        extraHeaders: { 'content-length': String(1024 * 1024 + 1) },
      }),
      { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
    )
    expect(oversizedResponse.status).toBe(413)
    await expect(oversizedResponse.json()).resolves.toEqual({ error: 'Webhook payload too large' })

    const verifyEm = activeOrm.em.fork({ clear: true })
    expect(await verifyEm.count(WebhookInboundReceiptEntity, {})).toBe(0)
    expect(await verifyEm.count(WebhookIngestionEntity, {})).toBe(0)
    expect(handledDeliveries).toHaveLength(0)
    expect(emittedEvents).toHaveLength(0)
    expect(reportedErrors).toHaveLength(3)
  }, 30_000)
})
