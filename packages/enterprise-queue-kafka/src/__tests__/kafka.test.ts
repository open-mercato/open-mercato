import { QueueDriverError } from '@open-mercato/queue/driver'
import {
  buildDeadLetterHeaders,
  buildForwardedRetryWorkHeaders,
  buildFreshPublishHeaders,
  buildRetryHeaders,
  extractEnvelopeMeta,
  parseAttemptHeader,
  parseRetryAtHeader,
  PartitionWatermarkTracker,
  prepareKafkaRoute,
  queueDriver,
} from '..'

function validRouteSettings(overrides: Record<string, unknown> = {}) {
  return {
    brokers: ['kafka-1.internal:9093'],
    expectedClusterId: 'cluster-prod-01',
    tls: true,
    topic: 'om.prod.todos.work',
    deadLetterTopic: 'om.prod.todos.dlt',
    consumerGroup: 'om.prod.todos.workers',
    ...overrides,
  }
}

describe('@open-mercato/enterprise-queue-kafka', () => {
  const originalEnterpriseFlag = process.env.OM_ENABLE_ENTERPRISE_MODULES

  afterEach(() => {
    if (originalEnterpriseFlag === undefined) {
      delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    } else {
      process.env.OM_ENABLE_ENTERPRISE_MODULES = originalEnterpriseFlag
    }
  })

  describe('manifest & activation', () => {
    it('exports queueDriver v1 with edition enterprise', () => {
      expect(queueDriver.contractVersion).toBe(1)
      expect(queueDriver.edition).toBe('enterprise')
      expect(queueDriver.packageVersion).toBe('0.11.0')
    })

    it('fails closed in createDriver when OM_ENABLE_ENTERPRISE_MODULES is not true', async () => {
      delete process.env.OM_ENABLE_ENTERPRISE_MODULES
      const route = prepareKafkaRoute({
        queueName: 'example-todos-bulk-complete',
        settings: validRouteSettings(),
      })
      await expect(
        queueDriver.createDriver({
          routes: new Map([['example-todos-bulk-complete', route]]),
          signal: AbortSignal.timeout(1_000),
          timeoutMs: 1_000,
        }),
      ).rejects.toMatchObject({ code: 'enterprise_required' })
    })
  })

  describe('prepareKafkaRoute validation & identities', () => {
    it('prepares a valid route with defaults and topic/group-separated identities', () => {
      const prepared = prepareKafkaRoute({
        queueName: 'example-todos-bulk-complete',
        settings: validRouteSettings({
          retryTopic: 'om.prod.todos.retry',
          retryDelayMs: 5_000,
          deliveryLimit: 8,
        }),
      })

      expect(prepared.capabilities).toEqual({
        maxPayloadBytes: 900_000,
        maxDelayMs: 0,
        leaseRenewal: false,
        abandonment: false,
        deadLetter: 'guaranteed',
        deadLetterRetentionMs: 604_800_000,
        statusMetrics: ['ready', 'retryReady', 'deadLetterReady', 'consumers'],
      })
      expect(prepared.settings.retryConsumerGroup).toBe('om.prod.todos.workers.retry')
      expect(prepared.settings.redriveConsumerGroup).toBe('om.prod.todos.workers.redrive')
      expect(prepared.sourceIdentity).not.toBe(prepared.deadLetterIdentity)
      expect(prepared.exclusiveIdentities).toHaveLength(4)
      expect(new Set([prepared.sourceIdentity, prepared.deadLetterIdentity, ...(prepared.exclusiveIdentities ?? [])]).size).toBe(6)
    })

    it('produces identical route identities across bootstrap aliases and broker subsets of the same cluster', () => {
      const routeA = prepareKafkaRoute({
        queueName: 'example-todos-bulk-complete',
        settings: validRouteSettings({
          brokers: ['127.0.0.1:9092'],
          tls: false,
          expectedClusterId: 'same-cluster-id',
        }),
      })
      const routeB = prepareKafkaRoute({
        queueName: 'example-todos-bulk-complete',
        settings: validRouteSettings({
          brokers: ['localhost:9092', '[::1]:9092'],
          tls: false,
          expectedClusterId: 'same-cluster-id',
        }),
      })

      expect(routeA.sourceIdentity).toBe(routeB.sourceIdentity)
      expect(routeA.deadLetterIdentity).toBe(routeB.deadLetterIdentity)
      expect(routeA.exclusiveIdentities).toEqual(routeB.exclusiveIdentities)
    })

    it('detects cross-queue topic and consumer-group aliasing across prepared routes', () => {
      const routeA = prepareKafkaRoute({
        queueName: 'queue-a',
        settings: validRouteSettings({
          topic: 'om.shared.work',
          deadLetterTopic: 'om.a.dlt',
          consumerGroup: 'om.a.workers',
        }),
      })
      const sameTopicDifferentGroup = prepareKafkaRoute({
        queueName: 'queue-b',
        settings: validRouteSettings({
          topic: 'om.shared.work',
          deadLetterTopic: 'om.b.dlt',
          consumerGroup: 'om.b.workers',
        }),
      })
      const workAliasesDeadLetter = prepareKafkaRoute({
        queueName: 'queue-c',
        settings: validRouteSettings({
          topic: 'om.a.dlt',
          deadLetterTopic: 'om.c.dlt',
          consumerGroup: 'om.c.workers',
        }),
      })
      const sharedConsumerGroup = prepareKafkaRoute({
        queueName: 'queue-d',
        settings: validRouteSettings({
          topic: 'om.d.work',
          deadLetterTopic: 'om.d.dlt',
          consumerGroup: 'om.a.workers',
        }),
      })

      const resourcesOf = (route: ReturnType<typeof prepareKafkaRoute>) => [
        route.sourceIdentity,
        ...(route.deadLetterIdentity ? [route.deadLetterIdentity] : []),
        ...(route.exclusiveIdentities ?? []),
      ]
      const hasCollision = (left: ReturnType<typeof prepareKafkaRoute>, right: ReturnType<typeof prepareKafkaRoute>) => {
        const set = new Set(resourcesOf(left))
        return resourcesOf(right).some((id) => set.has(id))
      }

      expect(hasCollision(routeA, sameTopicDifferentGroup)).toBe(true)
      expect(hasCollision(routeA, workAliasesDeadLetter)).toBe(true)
      expect(hasCollision(routeA, sharedConsumerGroup)).toBe(true)
    })

    it('rejects unknown fields, missing expectedClusterId, non-loopback tls:false, and topic/group collisions', () => {
      const invalidCases: Array<Record<string, unknown>> = [
        validRouteSettings({ unknownField: 1 }),
        validRouteSettings({ expectedClusterId: '' }),
        validRouteSettings({ expectedClusterId: '   ' }),
        validRouteSettings({ brokers: ['kafka-1.internal:9092'], tls: false }),
        validRouteSettings({ brokers: ['127.0.0.1:9092', 'kafka-1.internal:9092'], tls: false }),
        validRouteSettings({ brokers: ['0.0.0.0:9092'], tls: false }),
        validRouteSettings({ brokers: ['localhost.:9092'], tls: false }),
        validRouteSettings({ topic: 'same', deadLetterTopic: 'same' }),
        validRouteSettings({ topic: 't1', retryTopic: 't1', deadLetterTopic: 't2' }),
        validRouteSettings({ topic: 't1', retryTopic: 't2', deadLetterTopic: 't2' }),
        validRouteSettings({ consumerGroup: 'g1', redriveConsumerGroup: 'g1' }),
        validRouteSettings({ retryTopic: 't.retry', consumerGroup: 'g1', retryConsumerGroup: 'g1' }),
        validRouteSettings({ retryTopic: 't.retry', retryConsumerGroup: 'g.shared', redriveConsumerGroup: 'g.shared' }),
        // retryDelayMs / retryConsumerGroup rejected when retryTopic is omitted
        validRouteSettings({ retryDelayMs: 5_000 }),
        validRouteSettings({ retryConsumerGroup: 'om.prod.todos.retry-group' }),
        // Without retryTopic, deliveryLimit > 5 rejected
        validRouteSettings({ deliveryLimit: 6 }),
        // Without retryTopic, (deliveryLimit - 1) * inProcessBackoffMs > maxPollIntervalMs / 4 rejected
        validRouteSettings({ deliveryLimit: 5, inProcessBackoffMs: 2_000, maxPollIntervalMs: 10_000, sessionTimeoutMs: 6_000, heartbeatIntervalMs: 1_000 }),
        // sessionTimeoutMs >= maxPollIntervalMs rejected
        validRouteSettings({ sessionTimeoutMs: 30_000, maxPollIntervalMs: 30_000 }),
        // heartbeatIntervalMs > sessionTimeoutMs / 3 rejected
        validRouteSettings({ sessionTimeoutMs: 9_000, heartbeatIntervalMs: 3_001 }),
        // operatorAuth sharing passwordEnv with auth
        validRouteSettings({
          auth: { sasl: { mechanism: 'scram-sha-512', usernameEnv: 'U1', passwordEnv: 'SHARED_PASS' } },
          operatorAuth: { sasl: { mechanism: 'scram-sha-512', usernameEnv: 'U2', passwordEnv: 'SHARED_PASS' } },
        }),
        // maxPayloadBytes above 900_000 rejected
        validRouteSettings({ maxPayloadBytes: 900_001 }),
      ]

      for (const settings of invalidCases) {
        expect(() =>
          prepareKafkaRoute({ queueName: 'example-todos-bulk-complete', settings }),
        ).toThrow(QueueDriverError)
      }
    })
  })

  describe('envelope partition keying and headers', () => {
    const uuid1 = '11111111-1111-4111-8111-111111111111'
    const uuid2 = '22222222-2222-4222-8222-222222222222'
    const uuid3 = '33333333-3333-4333-8333-333333333333'

    it('defaults partition key to jobId and supports tenant-id UUID extraction across payload shapes', () => {
      const directTenant = JSON.stringify({
        version: 1,
        queueName: 'scheduler-execution',
        id: 'job-1',
        payload: { tenantId: uuid1 },
        metadata: { traceparent: '00-abc-def-01' },
      })
      expect(extractEnvelopeMeta(directTenant, 'job-id')).toMatchObject({
        jobId: 'job-1',
        partitionKey: 'job-1',
        traceparent: '00-abc-def-01',
      })
      expect(extractEnvelopeMeta(directTenant, 'tenant-id')).toMatchObject({
        partitionKey: uuid1,
      })

      const optionsTenant = JSON.stringify({
        version: 1,
        queueName: 'events',
        id: 'job-2',
        payload: { options: { tenantId: uuid2 } },
      })
      expect(extractEnvelopeMeta(optionsTenant, 'tenant-id').partitionKey).toBe(uuid2)

      const scopeTenant = JSON.stringify({
        version: 1,
        queueName: 'example-todos-bulk-complete',
        id: 'job-3',
        payload: { scope: { tenantId: uuid3.toUpperCase() } },
      })
      expect(extractEnvelopeMeta(scopeTenant, 'tenant-id').partitionKey).toBe(uuid3)

      // Never puts free-text PII into Kafka key; falls back to jobId
      const nonUuid = JSON.stringify({
        version: 1,
        queueName: 'example-todos-bulk-complete',
        id: 'job-4',
        payload: { tenantId: 'alice@example.com' },
      })
      expect(extractEnvelopeMeta(nonUuid, 'tenant-id').partitionKey).toBe('job-4')
    })

    it('builds fresh, retry, forwarded, redrive, and dead-letter headers cleanly', () => {
      const meta = extractEnvelopeMeta(
        JSON.stringify({
          version: 1,
          queueName: 'q1',
          id: 'job-99',
          payload: {},
          metadata: { traceparent: '00-123-456-01' },
        }),
        'job-id',
      )
      const fresh = buildFreshPublishHeaders('q1', meta)
      expect(fresh).toEqual({
        'x-om-queue': 'q1',
        'x-om-job-id': 'job-99',
        'x-om-attempt': '1',
        'x-om-envelope-version': '1',
        traceparent: '00-123-456-01',
      })

      const redriven = buildFreshPublishHeaders('q1', meta, { redrivenFromDlt: true })
      expect(redriven['x-om-redriven-from-dlt']).toBe('true')
      expect(redriven['x-om-attempt']).toBe('1')

      const retry = buildRetryHeaders(new Map(Object.entries(fresh)), 'q1', 2, 1797000005000)
      expect(retry['x-om-attempt']).toBe('2')
      expect(retry['x-om-retry-at']).toBe('1797000005000')
      expect(parseAttemptHeader(new Map(Object.entries(retry)))).toBe(2)
      expect(parseRetryAtHeader(new Map(Object.entries(retry)))).toBe(1797000005000)
      expect(parseRetryAtHeader(new Map([['x-om-retry-at', 'not-a-timestamp']]))).toBeNull()
      expect(parseRetryAtHeader(new Map())).toBeNull()

      const forwarded = buildForwardedRetryWorkHeaders(new Map(Object.entries(retry)), 'q1')
      expect(forwarded['x-om-attempt']).toBe('2')
      expect(forwarded['x-om-retry-at']).toBeUndefined()

      const dlq = buildDeadLetterHeaders({
        sourceHeaders: new Map(Object.entries(retry)),
        queueName: 'q1',
        reason: 'delivery_limit_exceeded',
        attempt: 5,
        originalTopic: 'om.work',
        originalPartition: 1,
        originalOffset: 42n,
        failedAt: '2026-12-11T12:00:00.000Z',
      })
      expect(dlq).toMatchObject({
        'x-om-dlq-reason': 'delivery_limit_exceeded',
        'x-om-attempt': '5',
        'x-om-original-topic': 'om.work',
        'x-om-original-partition': '1',
        'x-om-original-offset': '42',
        'x-om-failed-at': '2026-12-11T12:00:00.000Z',
      })
    })
  })

  describe('PartitionWatermarkTracker', () => {
    it('advances committed offset strictly to highest contiguous settled offset + 1 and rejects stale/duplicate offsets', () => {
      const tracker = new PartitionWatermarkTracker()
      expect(tracker.admit(10n, 1)).toBe(true)
      expect(tracker.admit(10n, 1)).toBe(false)
      expect(tracker.admit(9n, 1)).toBe(false)
      expect(tracker.admit(11n, 1)).toBe(true)
      expect(tracker.admit(12n, 1)).toBe(true)
      expect(tracker.inFlightCount).toBe(3)

      // Out-of-order settlement of 11 and 12 must NOT advance commit past 10!
      expect(tracker.settle(11n)).toBeNull()
      expect(tracker.settle(12n)).toBeNull()
      expect(tracker.getPendingCommit()).toBeNull()

      // Settling 10 immediately advances contiguous commit to 13!
      expect(tracker.settle(10n)).toEqual({ offset: 13n, leaderEpoch: 1 })
      expect(tracker.inFlightCount).toBe(0)

      tracker.markCommitted(13n)
      expect(tracker.getPendingCommit()).toBeNull()
      expect(tracker.admit(12n, 1)).toBe(false)

      tracker.reset()
      expect(tracker.inFlightCount).toBe(0)
      expect(tracker.getPendingCommit()).toBeNull()
    })
  })
})
