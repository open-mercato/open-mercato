import { createKafkaBroadcastProducer, createKafkaDirectFetchConsumer } from '@open-mercato/enterprise-kafka-kit'
import { EventTransportError } from '@open-mercato/events/transport'
import {
  KAFKA_EVENT_TRANSPORT_PACKAGE_NAME,
  createKafkaEventTransport,
  eventTransport,
  parseKafkaEventTransportSettings,
} from '../index'

jest.mock('@open-mercato/enterprise-kafka-kit', () => ({
  ...jest.requireActual('@open-mercato/enterprise-kafka-kit'),
  createKafkaBroadcastProducer: jest.fn(),
  createKafkaDirectFetchConsumer: jest.fn(),
  loadKafkaSdk: jest.fn(async () => ({ ListOffsetTimestamps: { LATEST: -1n } })),
}))

const producerFactory = jest.mocked(createKafkaBroadcastProducer)
const consumerFactory = jest.mocked(createKafkaDirectFetchConsumer)

function mockProducer(verify: (signal: AbortSignal) => Promise<void>) {
  const producer = { close: jest.fn(async () => {}), send: jest.fn(async () => {}) }
  producerFactory.mockResolvedValue({
    producer,
    guard: { verify },
  } as unknown as Awaited<ReturnType<typeof createKafkaBroadcastProducer>>)
  return producer
}

function createTestTransport() {
  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  return createKafkaEventTransport({
    brokers: ['127.0.0.1:9092'],
    expectedClusterId: 'cluster-abc-123',
    tls: false,
    topic: 'om.dev.browser-events',
    namespace: 'dev',
  })
}

describe('@open-mercato/enterprise-event-transport-kafka', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    producerFactory.mockReset()
    consumerFactory.mockReset()
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('closes each producer whose initial cluster verification fails', async () => {
    const transport = createTestTransport()
    const verify = async () => { throw new Error('[internal] Cluster verification failed') }

    try {
      const firstProducer = mockProducer(verify)
      await expect(transport.publish('{}')).rejects.toBeInstanceOf(EventTransportError)
      const secondProducer = mockProducer(verify)
      await expect(transport.publish('{}')).rejects.toBeInstanceOf(EventTransportError)

      expect(firstProducer.close).toHaveBeenCalledTimes(1)
      expect(secondProducer.close).toHaveBeenCalledTimes(1)
      expect(firstProducer.send).not.toHaveBeenCalled()
      expect(secondProducer.send).not.toHaveBeenCalled()
    } finally {
      await transport.close()
    }
  })

  it('aborts in-flight verification and closes the producer during shutdown', async () => {
    const transport = createTestTransport()
    const verifying = Promise.withResolvers<void>()
    const producer = mockProducer((signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true })
      verifying.resolve()
    }))

    const publish = expect(transport.publish('{}')).rejects.toBeInstanceOf(EventTransportError)
    await verifying.promise
    await transport.close()
    await publish

    expect(producer.close).toHaveBeenCalledTimes(1)
    expect(producer.send).not.toHaveBeenCalled()
    await expect(transport.publish('{}')).rejects.toMatchObject({ code: 'unavailable' })
    expect(producerFactory).toHaveBeenCalledTimes(1)
  })

  it('cancels a subscription waiting on metadata and awaits consumer cleanup on shutdown', async () => {
    const transport = createTestTransport()
    const metadataStarted = Promise.withResolvers<void>()
    const metadata = Promise.withResolvers<{
      topics: Map<string, { id: string; partitions: { leader: number }[] }>
    }>()
    const closeStarted = Promise.withResolvers<void>()
    const consumerClosed = Promise.withResolvers<void>()
    const consumer = {
      metadata: jest.fn(() => {
        metadataStarted.resolve()
        return metadata.promise
      }),
      listOffsets: jest.fn(async () => new Map([['om.dev.browser-events', [0n]]])),
      fetch: jest.fn(async () => []),
      on: jest.fn(),
      topics: { track: jest.fn() },
      close: jest.fn(() => {
        closeStarted.resolve()
        return consumerClosed.promise
      }),
    }
    consumerFactory.mockResolvedValue({
      consumer,
    } as unknown as Awaited<ReturnType<typeof createKafkaDirectFetchConsumer>>)
    const onMessage = jest.fn()
    const onStateChange = jest.fn()
    const subscription = expect(transport.subscribe({ onMessage, onStateChange }))
      .rejects.toMatchObject({ code: 'unavailable' })

    await Promise.race([
      metadataStarted.promise,
      subscription.then(() => { throw new Error('[internal] Subscription ended before metadata') }),
    ])
    const shutdown = transport.close()
    await Promise.race([
      closeStarted.promise,
      shutdown.then(() => { throw new Error('[internal] Shutdown skipped the pending consumer') }),
    ])
    const secondShutdown = transport.close()
    expect(secondShutdown).toBe(shutdown)
    metadata.resolve({
      topics: new Map([['om.dev.browser-events', { id: 'topic-id', partitions: [{ leader: 0 }] }]]),
    })
    consumerClosed.resolve()
    await shutdown
    await subscription

    expect(consumer.close).toHaveBeenCalledTimes(1)
    expect(consumer.metadata).toHaveBeenCalledTimes(1)
    expect(consumer.listOffsets).not.toHaveBeenCalled()
    expect(consumer.fetch).not.toHaveBeenCalled()
    expect(onMessage).not.toHaveBeenCalled()
    expect(onStateChange).not.toHaveBeenCalled()
    expect(consumerFactory).toHaveBeenCalledTimes(1)
  })

  it('exposes contract v1 enterprise definition metadata', () => {
    expect(eventTransport.id).toBe(KAFKA_EVENT_TRANSPORT_PACKAGE_NAME)
    expect(eventTransport.packageName).toBe(KAFKA_EVENT_TRANSPORT_PACKAGE_NAME)
    expect(eventTransport.contractVersion).toBe(1)
    expect(eventTransport.edition).toBe('enterprise')
  })

  it('fails closed with enterprise_required when OM_ENABLE_ENTERPRISE_MODULES is not true', () => {
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    expect(() =>
      createKafkaEventTransport({
        brokers: ['127.0.0.1:9092'],
        tls: false,
        topic: 'om.dev.browser-events',
        namespace: 'dev',
      }),
    ).toThrow(EventTransportError)

    try {
      createKafkaEventTransport({
        brokers: ['127.0.0.1:9092'],
        tls: false,
        topic: 'om.dev.browser-events',
        namespace: 'dev',
      })
    } catch (error) {
      expect((error as EventTransportError).code).toBe('enterprise_required')
    }
  })

  it('validates settings strictly and enforces TLS for non-loopback brokers', () => {
    const validLoopback = parseKafkaEventTransportSettings({
      brokers: ['127.0.0.1:9092', '[::1]:9093'],
      expectedClusterId: 'cluster-abc-123',
      tls: false,
      topic: 'om.dev.browser-events',
      namespace: 'dev-local',
    })
    expect(validLoopback.metadataRefreshMs).toBe(60_000)
    expect(validLoopback.publishTimeoutMs).toBe(3_000)
    expect(validLoopback.namespace).toBe('dev-local')
    expect(validLoopback.expectedClusterId).toBe('cluster-abc-123')

    // Non-loopback broker with tls: false MUST be rejected
    expect(() =>
      parseKafkaEventTransportSettings({
        brokers: ['kafka-1.internal:9092'],
        tls: false,
        topic: 'om.prod.browser-events',
        namespace: 'prod',
      }),
    ).toThrow(EventTransportError)

    // Mixed loopback + remote broker with tls: false MUST be rejected
    expect(() =>
      parseKafkaEventTransportSettings({
        brokers: ['127.0.0.1:9092', 'kafka-2.internal:9092'],
        tls: false,
        topic: 'om.prod.browser-events',
        namespace: 'prod',
      }),
    ).toThrow(EventTransportError)

    // Empty namespace rejected
    expect(() =>
      parseKafkaEventTransportSettings({
        brokers: ['127.0.0.1:9092'],
        tls: false,
        topic: 'om.dev.browser-events',
        namespace: '   ',
      }),
    ).toThrow(EventTransportError)

    // Unknown keys rejected (z.strictObject)
    expect(() =>
      parseKafkaEventTransportSettings({
        brokers: ['127.0.0.1:9092'],
        tls: false,
        topic: 'om.dev.browser-events',
        namespace: 'dev',
        unexpectedField: true,
      }),
    ).toThrow(EventTransportError)

    // Non-loopback broker with TLS + SASL env refs accepted
    const validProd = parseKafkaEventTransportSettings({
      brokers: ['kafka-1.internal:9093', 'kafka-2.internal:9093'],
      expectedClusterId: 'prod-cluster-id',
      tls: true,
      auth: {
        sasl: {
          mechanism: 'scram-sha-512',
          usernameEnv: 'KAFKA_USER',
          passwordEnv: 'KAFKA_PASS',
        },
      },
      topic: 'om.prod.browser-events',
      namespace: 'prod',
      metadataRefreshMs: 30_000,
      publishTimeoutMs: 2_500,
    })
    expect(validProd.tls).toBe(true)
    expect(validProd.brokers).toHaveLength(2)
    expect(validProd.metadataRefreshMs).toBe(30_000)
    expect(validProd.publishTimeoutMs).toBe(2_500)
  })

  it('creates a transport runtime when OM_ENABLE_ENTERPRISE_MODULES=true and closes cleanly', async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    const runtime = createKafkaEventTransport({
      brokers: ['127.0.0.1:9092'],
      tls: false,
      topic: 'om.dev.browser-events',
      namespace: 'dev',
    })
    expect(runtime.id).toBe(KAFKA_EVENT_TRANSPORT_PACKAGE_NAME)
    expect(runtime.namespace).toBe('dev')
    await runtime.close()
    await expect(runtime.publish('{}')).rejects.toMatchObject({
      name: 'EventTransportError',
      code: 'unavailable',
    })
  })
})
