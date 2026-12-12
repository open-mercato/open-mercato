import { createKafkaAdmin } from '@open-mercato/enterprise-kafka-kit'
import type { Admin, ClusterIdentityGuard } from '@open-mercato/enterprise-kafka-kit'
import { queueDriver } from '..'
import { startKafkaConsumer } from '../consumer'

jest.mock('../consumer', () => ({ startKafkaConsumer: jest.fn() }))
jest.mock('@open-mercato/enterprise-kafka-kit', () => ({
  ...jest.requireActual('@open-mercato/enterprise-kafka-kit'),
  createKafkaAdmin: jest.fn(),
}))

describe('Kafka consumer lifecycle', () => {
  const previousEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES

  afterEach(() => {
    jest.restoreAllMocks()
    if (previousEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    else process.env.OM_ENABLE_ENTERPRISE_MODULES = previousEnterprise
  })

  it('propagates fatal stops without leaving an unhandled bookkeeping rejection', async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    const stopped = Promise.withResolvers<void>()
    const close = jest.fn(async () => undefined)
    jest.mocked(startKafkaConsumer).mockResolvedValue({ stopped: stopped.promise, close })
    jest.mocked(createKafkaAdmin).mockResolvedValue({
      admin: { close: jest.fn(async () => undefined) } as unknown as Admin,
      guard: { verify: jest.fn(async () => undefined) } as unknown as ClusterIdentityGuard,
    })
    const route = queueDriver.prepareRoute({
      queueName: 'example-todos-bulk-complete',
      settings: {
        brokers: ['127.0.0.1:9092'],
        expectedClusterId: 'test-cluster',
        tls: false,
        topic: 'work',
        deadLetterTopic: 'dead',
        consumerGroup: 'workers',
      },
    })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['example-todos-bulk-complete', route]]),
      signal: AbortSignal.timeout(1_000),
      timeoutMs: 1_000,
    })
    const consumer = await runtime.startConsumer(route, {
      signal: AbortSignal.timeout(1_000),
      concurrency: 1,
      deliver: async () => 'ack',
    })
    const observedStop = expect(consumer.stopped).rejects.toThrow('consumer group lost')
    stopped.reject(new Error('consumer group lost'))
    await observedStop
    await new Promise<void>((resolve) => setImmediate(resolve))
    await runtime.close({ signal: AbortSignal.timeout(1_000) })
    expect(close).not.toHaveBeenCalled()
  })
})
