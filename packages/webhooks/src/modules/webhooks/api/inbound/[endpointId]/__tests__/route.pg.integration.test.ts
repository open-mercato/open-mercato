/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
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
const OTHER_SOURCE_KEY = 'pg_rate_limit_other_source'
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
    seedEm.persist(seedEm.create(InboundEndpointConfigEntity, {
      sourceKey: OTHER_SOURCE_KEY,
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

    for (const sourceKey of [SOURCE_KEY, OTHER_SOURCE_KEY]) {
      registerWebhookSource({
        key: sourceKey,
        label: `PG Test Source (${sourceKey})`,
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
        meta: { source: sourceKey, event: 'order.paid', id: `pg_test:${sourceKey}:order_paid` },
        handler: async () => ({
          default: async (payload) => {
            handledDeliveries.push(payload)
          },
        }),
      })
    }

    mockResolve.mockImplementation((key: string) => {
      if (key === 'em') return activeOrm.em.fork({ clear: true })
      if (key === 'rateLimiterService') return activeLimiter
      if (key === 'integrationCredentialsService') {
        return {
          resolve: async (integrationId: string, scope: { tenantId: string; organizationId: string }) => {
            if (
              (integrationId === `webhook_source_${SOURCE_KEY}` || integrationId === `webhook_source_${OTHER_SOURCE_KEY}`)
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
    endpointId?: string
    messageId: string
    secret?: string
    timestampSeconds?: number
    payload?: Record<string, unknown>
    extraHeaders?: Record<string, string>
  }): Request {
    const endpointId = options.endpointId ?? SOURCE_KEY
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
    return new Request(`http://localhost/api/webhooks/inbound/${endpointId}`, {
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

  describe('configurable inbound webhook rate limits against PostgreSQL', () => {
    const rateLimitEnvKeys = [
      'RATE_LIMIT_WEBHOOKS_INBOUND_POINTS',
      'RATE_LIMIT_WEBHOOKS_INBOUND_DURATION',
      'RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION',
      'RATE_LIMIT_ENABLED',
      'OM_INTEGRATION_TEST',
    ] as const
    let savedEnv: Partial<Record<(typeof rateLimitEnvKeys)[number], string | undefined>> = {}

    beforeEach(() => {
      savedEnv = {}
      for (const key of rateLimitEnvKeys) {
        savedEnv[key] = process.env[key]
        delete process.env[key]
      }
    })

    afterEach(() => {
      for (const key of rateLimitEnvKeys) {
        const previous = savedEnv[key]
        if (previous === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = previous
        }
      }
    })

    it('enforces configured low limit and block duration on signed requests while keeping another endpoint bucket usable', async () => {
      const activeOrm = orm
      if (!activeOrm || !activeLimiter) throw new Error('[internal] Test harness unavailable')

      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_POINTS = '2'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_DURATION = '60'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION = '15'

      const firstId = `evt_rl_1_${randomUUID()}`
      const secondId = `evt_rl_2_${randomUUID()}`
      const blockedId = `evt_rl_blocked_${randomUUID()}`
      const otherEndpointId = `evt_rl_other_${randomUUID()}`

      const first = await POST(
        buildSignedRequest({ messageId: firstId }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(first.status).toBe(200)
      await expect(first.json()).resolves.toEqual({ ok: true })

      const second = await POST(
        buildSignedRequest({ messageId: secondId }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(second.status).toBe(200)
      await expect(second.json()).resolves.toEqual({ ok: true })

      const limited = await POST(
        buildSignedRequest({ messageId: blockedId }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(limited.status).toBe(429)
      expect(limited.headers.get('X-RateLimit-Limit')).toBe('2')
      expect(limited.headers.get('X-RateLimit-Remaining')).toBe('0')
      const retryAfter = Number(limited.headers.get('Retry-After'))
      expect(retryAfter).toBeGreaterThan(0)
      expect(retryAfter).toBeLessThanOrEqual(15)

      const limitedBadSig = await POST(
        buildSignedRequest({ messageId: `evt_rl_bad_sig_${randomUUID()}`, secret: WRONG_SECRET }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(limitedBadSig.status).toBe(429)

      const otherEndpointResponse = await POST(
        buildSignedRequest({ endpointId: OTHER_SOURCE_KEY, messageId: otherEndpointId }),
        { params: Promise.resolve({ endpointId: OTHER_SOURCE_KEY }) },
      )
      expect(otherEndpointResponse.status).toBe(200)
      await expect(otherEndpointResponse.json()).resolves.toEqual({ ok: true })

      await waitFor(async () => {
        const row = await activeOrm.em.fork({ clear: true }).findOne(WebhookIngestionEntity, {
          sourceKey: OTHER_SOURCE_KEY,
          externalMessageId: otherEndpointId,
          tenantId,
          organizationId,
        })
        return row?.status === 'processed' ? row : null
      })

      const verifyEm = activeOrm.em.fork({ clear: true })
      expect(await verifyEm.count(WebhookInboundReceiptEntity, { endpointId: SOURCE_KEY })).toBe(2)
      expect(await verifyEm.count(WebhookInboundReceiptEntity, { endpointId: OTHER_SOURCE_KEY })).toBe(1)
      expect(await verifyEm.findOne(WebhookInboundReceiptEntity, { endpointId: SOURCE_KEY, messageId: blockedId })).toBeNull()
    }, 30_000)

    it('isolates trusted-proxy IP buckets and enforces configured window expiry and extra block duration', async () => {
      const activeOrm = orm
      if (!activeOrm) throw new Error('[internal] Test harness unavailable')

      await activeLimiter?.destroy()
      activeLimiter = new RateLimiterService({
        enabled: true,
        strategy: 'memory',
        keyPrefix: `pg-webhooks-window-${randomUUID()}`,
        trustProxyDepth: 1,
      })

      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_POINTS = '1'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_DURATION = '2'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION = '0'

      const ipA = { 'x-forwarded-for': '203.0.113.10' }
      const ipB = { 'x-forwarded-for': '203.0.113.11' }
      const ipBlocked = { 'x-forwarded-for': '203.0.113.20' }

      const allowedA = await POST(
        buildSignedRequest({ messageId: `evt_win_a1_${randomUUID()}`, extraHeaders: ipA }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(allowedA.status).toBe(200)

      const limitedA = await POST(
        buildSignedRequest({ messageId: `evt_win_a2_${randomUUID()}`, extraHeaders: ipA }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(limitedA.status).toBe(429)
      expect(limitedA.headers.get('X-RateLimit-Limit')).toBe('1')
      const windowRetryAfter = Number(limitedA.headers.get('Retry-After'))
      expect(windowRetryAfter).toBeGreaterThanOrEqual(1)
      expect(windowRetryAfter).toBeLessThanOrEqual(2)

      const allowedB = await POST(
        buildSignedRequest({ messageId: `evt_win_b1_${randomUUID()}`, extraHeaders: ipB }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(allowedB.status).toBe(200)

      await new Promise((resolve) => setTimeout(resolve, 2_150))

      const recoveredA = await POST(
        buildSignedRequest({ messageId: `evt_win_a3_${randomUUID()}`, extraHeaders: ipA }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(recoveredA.status).toBe(200)

      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION = '6'

      const firstBlockedIp = await POST(
        buildSignedRequest({ messageId: `evt_blk_1_${randomUUID()}`, extraHeaders: ipBlocked }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(firstBlockedIp.status).toBe(200)

      const secondBlockedIp = await POST(
        buildSignedRequest({ messageId: `evt_blk_2_${randomUUID()}`, extraHeaders: ipBlocked }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(secondBlockedIp.status).toBe(429)
      const blockRetryAfter = Number(secondBlockedIp.headers.get('Retry-After'))
      expect(blockRetryAfter).toBeGreaterThanOrEqual(4)
      expect(blockRetryAfter).toBeLessThanOrEqual(6)

      await new Promise((resolve) => setTimeout(resolve, 2_150))

      const stillBlocked = await POST(
        buildSignedRequest({ messageId: `evt_blk_3_${randomUUID()}`, extraHeaders: ipBlocked }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(stillBlocked.status).toBe(429)

      const verifyEm = activeOrm.em.fork({ clear: true })
      expect(await verifyEm.count(WebhookInboundReceiptEntity, { endpointId: SOURCE_KEY })).toBe(4)
    }, 30_000)

    it('preserves the default 60/60s ceiling when unset or invalid and honors RATE_LIMIT_ENABLED=false', async () => {
      const activeOrm = orm
      if (!activeOrm || !activeLimiter) throw new Error('[internal] Test harness unavailable')

      for (let i = 0; i < 60; i += 1) {
        const res = await POST(
          buildSignedRequest({ messageId: `evt_def_${i}_${randomUUID()}` }),
          { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
        )
        expect(res.status).toBe(200)
      }

      const defaultLimited = await POST(
        buildSignedRequest({ messageId: `evt_def_61_${randomUUID()}` }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(defaultLimited.status).toBe(429)
      expect(defaultLimited.headers.get('X-RateLimit-Limit')).toBe('60')
      expect(defaultLimited.headers.get('X-RateLimit-Remaining')).toBe('0')
      const defaultRetryAfter = Number(defaultLimited.headers.get('Retry-After'))
      expect(defaultRetryAfter).toBeGreaterThan(0)
      expect(defaultRetryAfter).toBeLessThanOrEqual(60)
      expect(await activeOrm.em.fork({ clear: true }).count(WebhookInboundReceiptEntity, { endpointId: SOURCE_KEY })).toBe(60)

      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_POINTS = 'invalid'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_DURATION = '-1'
      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_BLOCK_DURATION = 'Infinity'

      const invalidFallback1 = await POST(
        buildSignedRequest({ endpointId: OTHER_SOURCE_KEY, messageId: `evt_inv_1_${randomUUID()}` }),
        { params: Promise.resolve({ endpointId: OTHER_SOURCE_KEY }) },
      )
      const invalidFallback2 = await POST(
        buildSignedRequest({ endpointId: OTHER_SOURCE_KEY, messageId: `evt_inv_2_${randomUUID()}` }),
        { params: Promise.resolve({ endpointId: OTHER_SOURCE_KEY }) },
      )
      expect(invalidFallback1.status).toBe(200)
      expect(invalidFallback2.status).toBe(200)
      const fallbackState = await activeLimiter.get(`${OTHER_SOURCE_KEY}:global`, {
        points: 60,
        duration: 60,
        keyPrefix: `webhooks:inbound:${OTHER_SOURCE_KEY}`,
      })
      expect(fallbackState?.remainingPoints).toBe(58)

      process.env.RATE_LIMIT_WEBHOOKS_INBOUND_POINTS = '1'
      process.env.RATE_LIMIT_ENABLED = 'false'
      await activeLimiter.destroy()
      activeLimiter = new RateLimiterService(readRateLimitConfig())

      const disabled1 = await POST(
        buildSignedRequest({ messageId: `evt_dis_1_${randomUUID()}` }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      const disabled2 = await POST(
        buildSignedRequest({ messageId: `evt_dis_2_${randomUUID()}` }),
        { params: Promise.resolve({ endpointId: SOURCE_KEY }) },
      )
      expect(disabled1.status).toBe(200)
      expect(disabled2.status).toBe(200)
    }, 60_000)
  })
})
