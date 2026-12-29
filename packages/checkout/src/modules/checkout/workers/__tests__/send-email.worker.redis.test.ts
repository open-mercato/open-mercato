import { randomUUID } from 'node:crypto'
import { createConnection, createServer, type Socket } from 'node:net'
import { renderToStaticMarkup } from 'react-dom/server'
import Redis from 'ioredis'
import type { Queue, QueueStrategyType, AsyncQueueOptions, LocalQueueOptions } from '@open-mercato/queue'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import * as rateLimitConfig from '@open-mercato/shared/lib/ratelimit/config'
import { dispatchCheckoutEmailJob } from '../../lib/emailQueue'
import handleEmail, { CHECKOUT_EMAIL_QUEUE, type CheckoutEmailJob } from '../send-email.worker'
import handleSessionStarted from '../../subscribers/session-started-email'

const mockSendEmail = jest.fn()
const mockTransactions = new Map<string, Record<string, unknown>>()
const mockLinks = new Map<string, Record<string, unknown>>()
const mockQueues: Queue<CheckoutEmailJob>[] = []
let mockQueueNamespace = ''
let mockCurrentContainer: { resolve: <T = unknown>(name: string) => T }

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockCurrentContainer,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (_em: unknown, entity: { name: string }, filter: Record<string, unknown>) => {
    const row = (entity.name === 'CheckoutTransaction' ? mockTransactions : mockLinks).get(String(filter.id))
    return row && row.tenantId === filter.tenantId && row.organizationId === filter.organizationId ? row : null
  },
}))

jest.mock('@open-mercato/core/modules/notifications/lib/deliveryConfig', () => ({
  DEFAULT_NOTIFICATION_DELIVERY_CONFIG: { strategies: { email: { enabled: true } } },
  resolveNotificationDeliveryConfig: async () => ({ strategies: { email: { enabled: true } } }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string, fallbackOrVars?: unknown, vars?: Record<string, string>) => {
      const fallback = typeof fallbackOrVars === 'string'
        ? fallbackOrVars
        : key.endsWith('.greeting') ? 'Hello {firstName}, {linkTitle}' : key
      const variables = typeof fallbackOrVars === 'object' && fallbackOrVars !== null
        ? fallbackOrVars as Record<string, string>
        : vars
      return fallback.replace(/\{(\w+)\}/g, (match, name: string) => variables?.[name] ?? match)
    },
  }),
}))

jest.mock('@open-mercato/queue', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/queue')>('@open-mercato/queue')
  return {
    ...actual,
    createQueue: (name: string, strategy: QueueStrategyType, options?: AsyncQueueOptions<CheckoutEmailJob> | LocalQueueOptions<CheckoutEmailJob>) => {
      const queue = actual.createQueue<CheckoutEmailJob>(name + '-' + mockQueueNamespace, strategy, options)
      mockQueues.push(queue)
      return queue
    },
  }
})

const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

async function waitUntil(condition: () => Promise<boolean>, expected: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error('[internal] Timed out waiting for ' + expected)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function startProxy(upstreamUrl: string) {
  const upstream = new URL(upstreamUrl)
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    const remote = createConnection({ host: upstream.hostname, port: Number(upstream.port || 6379) })
    for (const socket of [client, remote]) {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    }
    client.on('error', () => remote.destroy())
    remote.on('error', () => client.destroy())
    client.pipe(remote)
    remote.pipe(client)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('[internal] Redis proxy has no TCP address')
  const url = new URL(upstreamUrl)
  url.hostname = '127.0.0.1'
  url.port = String(address.port)
  return {
    url: url.toString(),
    async close() {
      if (!server.listening) return
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    },
  }
}

describe('checkout distributed-budget CI configuration', () => {
  it('uses the existing real Redis fixture in the shared CI test job', () => {
    if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'test') expect(redisUrl).toBeDefined()
  })
})

describeWithRedis('checkout email dispatch with real shared Redis', () => {
  const scope = { tenantId: 'tenant-one', organizationId: 'org-one' }
  const previousEnvironment = {
    redis: process.env.REDIS_URL,
    queue: process.env.QUEUE_STRATEGY,
    customTextPoints: process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS,
    customTextDuration: process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION,
    customTextBlockDuration: process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION,
    errorRecipientPoints: process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_POINTS,
    errorRecipientDuration: process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_DURATION,
    errorRecipientBlockDuration: process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_BLOCK_DURATION,
    errorLinkPoints: process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_POINTS,
    errorLinkDuration: process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_DURATION,
    errorLinkBlockDuration: process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_BLOCK_DURATION,
  }
  let proxy: Awaited<ReturnType<typeof startProxy>>
  let redis: Redis
  let services: RateLimiterService[]
  let contexts: Array<{ resolve: <T = unknown>(name: string) => T }>
  let prefix: string

  beforeEach(async () => {
    jest.clearAllMocks()
    mockTransactions.clear()
    mockLinks.clear()
    mockQueues.length = 0
    mockQueueNamespace = randomUUID()
    prefix = 'checkout-budget-' + randomUUID()
    process.env.REDIS_URL = redisUrl
    process.env.QUEUE_STRATEGY = 'local'
    delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS
    delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION
    delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION
    delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_POINTS
    delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_DURATION
    delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_BLOCK_DURATION
    delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_POINTS
    delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_DURATION
    delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_BLOCK_DURATION
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: 1 })
    await redis.ping()
    proxy = await startProxy(redisUrl!)
    const config = { enabled: true, strategy: 'redis' as const, redisUrl: proxy.url, keyPrefix: prefix, trustProxyDepth: 0 }
    jest.spyOn(rateLimitConfig, 'readRateLimitConfig').mockReturnValue(config)
    services = [new RateLimiterService(config), new RateLimiterService(config)]
    await Promise.all(services.map((service) => service.initialize()))
    for (const service of services) {
      await waitUntil(async () => !(await service.consume('ready', {
        points: 1000, duration: 60, keyPrefix: 'readiness', requireShared: true,
      })).degraded, 'an independent Redis limiter connection')
    }
    contexts = services.map((service) => ({
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return { fork: () => ({}) } as T
        if (name === 'rateLimiterService') return service as T
        throw new Error('[internal] Unexpected dependency: ' + name)
      },
    }))
  })

  afterEach(async () => {
    try {
      if (mockQueues.length) await mockQueues[0].clear()
      await Promise.all(mockQueues.map((queue) => queue.close()))
      await Promise.all((services ?? []).map((service) => service.destroy()))
      await proxy?.close()
      if (redis) {
        const keys = await redis.keys(prefix + ':*')
        if (keys.length) await redis.del(...keys)
        await redis.quit()
      }
    } finally {
      jest.restoreAllMocks()
      if (previousEnvironment.redis === undefined) delete process.env.REDIS_URL
      else process.env.REDIS_URL = previousEnvironment.redis
      if (previousEnvironment.queue === undefined) delete process.env.QUEUE_STRATEGY
      else process.env.QUEUE_STRATEGY = previousEnvironment.queue
      if (previousEnvironment.customTextPoints === undefined) delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS
      else process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS = previousEnvironment.customTextPoints
      if (previousEnvironment.customTextDuration === undefined) delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION
      else process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION = previousEnvironment.customTextDuration
      if (previousEnvironment.customTextBlockDuration === undefined) delete process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION
      else process.env.RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION = previousEnvironment.customTextBlockDuration
      if (previousEnvironment.errorRecipientPoints === undefined) delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_POINTS
      else process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_POINTS = previousEnvironment.errorRecipientPoints
      if (previousEnvironment.errorRecipientDuration === undefined) delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_DURATION
      else process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_DURATION = previousEnvironment.errorRecipientDuration
      if (previousEnvironment.errorRecipientBlockDuration === undefined) delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_BLOCK_DURATION
      else process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_BLOCK_DURATION = previousEnvironment.errorRecipientBlockDuration
      if (previousEnvironment.errorLinkPoints === undefined) delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_POINTS
      else process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_POINTS = previousEnvironment.errorLinkPoints
      if (previousEnvironment.errorLinkDuration === undefined) delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_DURATION
      else process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_DURATION = previousEnvironment.errorLinkDuration
      if (previousEnvironment.errorLinkBlockDuration === undefined) delete process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_BLOCK_DURATION
      else process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_BLOCK_DURATION = previousEnvironment.errorLinkBlockDuration
    }
  })

  function fixture(type: CheckoutEmailJob['type'], options: {
    email?: string
    firstName?: string
    linkId?: string
    tenantId?: string
    organizationId?: string
    title?: string
    customSubject?: string
    customBody?: string
  } = {}): CheckoutEmailJob {
    const tenantId = options.tenantId ?? scope.tenantId
    const organizationId = options.organizationId ?? scope.organizationId
    const linkId = options.linkId ?? 'link-one'
    const transactionId = randomUUID()
    mockTransactions.set(transactionId, {
      id: transactionId, linkId, tenantId, organizationId,
      email: options.email ?? 'Buyer@Example.com',
      firstName: options.firstName ?? 'Buyer',
      amount: '10.00',
      currencyCode: 'USD',
    })
    mockLinks.set(linkId, {
      id: linkId,
      tenantId,
      organizationId,
      title: options.title ?? 'Fixture',
      ...(options.customSubject ? { [`${type}EmailSubject`]: options.customSubject } : {}),
      ...(options.customBody ? { [`${type}EmailBody`]: options.customBody } : {}),
    })
    return { type, transactionId, tenantId, organizationId }
  }

  async function dispatch(worker: number, payload: CheckoutEmailJob) {
    mockCurrentContainer = contexts[worker]
    await dispatchCheckoutEmailJob(payload)
  }

  it('shares normalized recipient limits across independent workers and isolates tenant/organization scope', async () => {
    for (let index = 0; index < 3; index += 1) {
      await dispatch(index % 2, fixture('start', { linkId: 'link-' + index }))
    }
    await dispatch(1, fixture('start', { email: ' buyer@example.com ', linkId: 'another-link' }))
    expect(mockSendEmail).toHaveBeenCalledTimes(3)
    await dispatch(0, fixture('start', { tenantId: 'tenant-two' }))
    await dispatch(1, fixture('start', { organizationId: 'org-two' }))
    expect(mockSendEmail).toHaveBeenCalledTimes(5)
  })

  it('shares link limits across workers/recipients and isolates another link and both scopes', async () => {
    for (let index = 0; index < 100; index += 1) {
      await dispatch(index % 2, fixture('start', { email: 'buyer-' + index + '@example.com' }))
    }
    await dispatch(1, fixture('start', { email: 'next@example.com' }))
    expect(mockSendEmail).toHaveBeenCalledTimes(100)
    await dispatch(0, fixture('start', { email: 'next@example.com', linkId: 'link-two' }))
    await dispatch(1, fixture('start', { email: 'next@example.com', tenantId: 'tenant-two' }))
    await dispatch(0, fixture('start', { email: 'next@example.com', organizationId: 'org-two' }))
    expect(mockSendEmail).toHaveBeenCalledTimes(103)
  })

  it('shares normalized error recipient limits across workers independently of the start budget', async () => {
    for (let index = 0; index < 3; index += 1) {
      await dispatch(index % 2, fixture('start', { linkId: 'link-' + index }))
    }
    await dispatch(1, fixture('start', { email: ' buyer@example.com ', linkId: 'another-link' }))
    expect(mockSendEmail).toHaveBeenCalledTimes(3)

    for (let index = 0; index < 3; index += 1) {
      await dispatch(index % 2, fixture('error', { linkId: 'link-' + index }))
    }
    await dispatch(1, fixture('error', { email: ' buyer@example.com ', linkId: 'another-link' }))
    expect(mockSendEmail).toHaveBeenCalledTimes(6)

    await dispatch(0, fixture('error', { tenantId: 'tenant-two' }))
    await dispatch(1, fixture('error', { organizationId: 'org-two' }))
    expect(mockSendEmail).toHaveBeenCalledTimes(8)
  })

  it('fails closed on a real Redis outage through inline dispatch/subscriber while receipts remain available', async () => {
    await dispatch(0, fixture('start'))
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    await proxy.close()
    await expect(dispatch(1, fixture('start'))).rejects.toThrow('budget is unavailable')
    mockCurrentContainer = contexts[0]
    const payload = fixture('start')
    await expect(handleSessionStarted(payload)).resolves.toBeUndefined()
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockQueues).toHaveLength(0)
    await dispatch(0, fixture('success', {
      firstName: 'Outage Attacker https://evil.test',
      title: 'Outage Promo Title',
      customSubject: 'Outage Custom Receipt Subject',
      customBody: 'Outage Custom Receipt Body',
    }))
    await dispatch(1, fixture('error', {
      firstName: 'Outage Attacker https://evil.test',
      title: 'Outage Error Title',
      customSubject: 'Outage Custom Error Subject',
      customBody: 'Outage Custom Error Body',
    }))
    expect(mockSendEmail).toHaveBeenCalledTimes(3)
    for (const [receiptCall] of mockSendEmail.mock.calls.slice(1)) {
      const html = renderToStaticMarkup(receiptCall.react)
      expect(receiptCall.subject).not.toContain('Outage Custom')
      expect(receiptCall.subject).not.toContain('Outage Promo Title')
      expect(receiptCall.subject).not.toContain('Outage Error Title')
      expect(html).not.toContain('Outage Custom')
      expect(html).not.toContain('Outage Promo Title')
      expect(html).not.toContain('Outage Error Title')
      expect(html).not.toContain('Outage Attacker')
      expect(html).not.toContain('evil.test')
      expect(html).toContain('checkout.systemEmails.common.customerFallback')
      expect(html).toContain('checkout.systemEmails.common.linkTitleFallback')
    }
  })

  it('shares the tenant daily custom-text budget across workers, links, organizations, and email types while isolating other tenants', async () => {
    const types: Array<CheckoutEmailJob['type']> = ['start', 'success', 'error']
    for (let index = 0; index < 20; index += 1) {
      const type = types[index % types.length]
      await dispatch(index % 2, fixture(type, {
        email: `buyer-${index}@example.com`,
        firstName: `AttackerName ${index} https://evil.test`,
        linkId: `link-${index % 4}`,
        organizationId: `org-${index % 2}`,
        title: `Promo Title ${index}`,
        customSubject: `Promo Subject ${index}`,
        customBody: `Promo Body ${index} for {{linkTitle}}`,
      }))
      const sent = mockSendEmail.mock.calls[mockSendEmail.mock.calls.length - 1][0]
      const html = renderToStaticMarkup(sent.react)
      expect(sent.subject).toBe(`Promo Subject ${index}`)
      expect(html).toContain(`Promo Body ${index} for Promo Title ${index}`)
    }

    for (let offset = 0; offset < 3; offset += 1) {
      const index = 20 + offset
      await dispatch(offset % 2, fixture(types[offset], {
        email: `buyer-${index}@example.com`,
        firstName: `AttackerName ${index} https://evil.test`,
        linkId: `link-over-${offset}`,
        organizationId: `org-${offset % 2}`,
        title: `Promo Title ${index}`,
        customSubject: `Promo Subject ${index}`,
        customBody: `Promo Body ${index}`,
      }))
      const sent = mockSendEmail.mock.calls[mockSendEmail.mock.calls.length - 1][0]
      const html = renderToStaticMarkup(sent.react)
      expect(sent.subject).not.toContain(`Promo Subject ${index}`)
      expect(sent.subject).not.toContain(`Promo Title ${index}`)
      expect(html).not.toContain(`Promo Body ${index}`)
      expect(html).not.toContain(`Promo Title ${index}`)
      expect(html).not.toContain(`AttackerName ${index}`)
      expect(html).not.toContain('evil.test')
      expect(html).toContain('checkout.systemEmails.common.customerFallback')
      expect(html).toContain('checkout.systemEmails.common.linkTitleFallback')
    }

    expect(mockSendEmail).toHaveBeenCalledTimes(23)

    await dispatch(1, fixture('success', {
      tenantId: 'tenant-two',
      organizationId: 'org-two',
      linkId: 'link-tenant-two',
      email: 'other@example.com',
      title: 'Other Tenant Title',
      customSubject: 'Other Tenant Subject',
      customBody: 'Other Tenant Body for {{linkTitle}}',
    }))
    const otherSent = mockSendEmail.mock.calls[mockSendEmail.mock.calls.length - 1][0]
    const otherHtml = renderToStaticMarkup(otherSent.react)
    expect(otherSent.subject).toBe('Other Tenant Subject')
    expect(otherHtml).toContain('Other Tenant Body for Other Tenant Title')
  })

  it('uses real async dispatch and retries outage failures without delivering start mail or blocking receipts', async () => {
    const { createQueue } = await import('@open-mercato/queue')
    const queue = createQueue<CheckoutEmailJob>(CHECKOUT_EMAIL_QUEUE, 'async')
    const attempts: number[] = []
    await queue.process(async (job, context) => {
      if (job.payload.type === 'start') attempts.push(context.attemptNumber)
      await handleEmail(job, { ...context, resolve: contexts[context.attemptNumber % 2].resolve })
    })
    process.env.QUEUE_STRATEGY = 'async'
    await proxy.close()
    await dispatch(0, fixture('start'))
    await waitUntil(async () => (await queue.getJobCounts()).failed === 1, 'the async start job to exhaust real queue retries')
    expect(attempts).toEqual([1, 2, 3])
    expect(mockSendEmail).not.toHaveBeenCalled()
    await dispatch(0, fixture('success', {
      title: 'Async Outage Title',
      customSubject: 'Async Outage Subject',
      customBody: 'Async Outage Body',
    }))
    await dispatch(1, fixture('error', {
      title: 'Async Outage Error Title',
      customSubject: 'Async Outage Error Subject',
      customBody: 'Async Outage Error Body',
    }))
    await waitUntil(async () => mockSendEmail.mock.calls.length === 2, 'success and error receipts outside the start budget')
    for (const [receiptCall] of mockSendEmail.mock.calls) {
      const html = renderToStaticMarkup(receiptCall.react)
      expect(receiptCall.subject).not.toContain('Async Outage')
      expect(html).not.toContain('Async Outage')
      expect(html).toContain('checkout.systemEmails.common.linkTitleFallback')
    }
  })
})
