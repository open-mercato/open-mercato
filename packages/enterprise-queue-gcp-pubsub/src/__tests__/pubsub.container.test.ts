import { PubSub } from '@google-cloud/pubsub'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { verifyQueueDriverConformance } from '@open-mercato/queue/testing'
import { queueDriver } from '../index'

const image = 'gcr.io/google.com/cloudsdktool/google-cloud-cli:592.0.0-emulators'
const enabled = process.env.OM_QUEUE_PUBSUB_CONTAINER_TESTS === '1'
const describeContainer = enabled ? describe : describe.skip

const settings = {
  projectId: 'mercato-test', topic: 'test-work', subscription: 'test-work-subscription',
  deadLetterTopic: 'test-dead-letter', deadLetterSubscription: 'test-dead-letter-inspection',
}

function waitFor<Value>(operation: () => Promise<Value>, predicate: (value: Value) => boolean): Promise<Value> {
  const signal = AbortSignal.timeout(25_000)
  return (async () => {
    for (;;) {
      signal.throwIfAborted()
      const value = await operation()
      if (predicate(value)) return value
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  })()
}

describeContainer('Pub/Sub emulator preflight', () => {
  let container: StartedTestContainer | undefined
  let client: PubSub | undefined
  const priorEmulatorHost = process.env.PUBSUB_EMULATOR_HOST
  const priorEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES

  beforeAll(async () => {
    container = await new GenericContainer(image)
      .withExposedPorts(8085)
      .withCommand(['gcloud', 'beta', 'emulators', 'pubsub', 'start', '--host-port=0.0.0.0:8085', '--project=mercato-test'])
      .withWaitStrategy(Wait.forLogMessage(/Server started, listening on 8085/))
      .withStartupTimeout(90_000)
      .start()
    process.env.PUBSUB_EMULATOR_HOST = `${container.getHost()}:${container.getMappedPort(8085)}`
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    client = new PubSub({ projectId: settings.projectId })
    const [source] = await client.createTopic(settings.topic)
    const [deadLetter] = await client.createTopic(settings.deadLetterTopic)
    await Promise.all([
      source.createSubscription(settings.subscription, {
        deadLetterPolicy: { deadLetterTopic: deadLetter.name, maxDeliveryAttempts: 5 },
        ackDeadlineSeconds: 10,
      }),
      deadLetter.createSubscription(settings.deadLetterSubscription, { ackDeadlineSeconds: 10 }),
    ])
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.close()
    } finally {
      if (priorEmulatorHost === undefined) delete process.env.PUBSUB_EMULATOR_HOST
      else process.env.PUBSUB_EMULATOR_HOST = priorEmulatorHost
      if (priorEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
      else process.env.OM_ENABLE_ENTERPRISE_MODULES = priorEnterprise
      await container?.stop()
    }
  })

  it('delivers, redelivers and acknowledges a conformance envelope through the real emulator', async () => {
    await verifyQueueDriverConformance({ queueName: 'fixture-queue', definition: queueDriver, settings })
  })

  it('redrives a forwarded job to its source and leaves malformed or foreign jobs unacknowledged', async () => {
    const route = queueDriver.prepareRoute({ queueName: 'fixture-queue', settings })
    const runtime = await queueDriver.createDriver({
      routes: new Map([['fixture-queue', route]]), signal: AbortSignal.timeout(15_000), timeoutMs: 15_000,
    })
    const payload = JSON.stringify({ id: 'retained-id', queueName: 'fixture-queue' })
    const secondPayload = JSON.stringify({ id: 'second-retained-id', queueName: 'fixture-queue' })
    const seen = new Set<string>()
    const deadLetter = client?.topic(settings.deadLetterTopic)
    if (!deadLetter) throw new Error('[internal] Emulator fixture is not available')
    const [observer] = await deadLetter.createSubscription('test-dead-letter-observer')
    let forwarded: string | undefined
    observer.on('message', (message) => {
      forwarded = message.attributes.CloudPubSubDeadLetterSourceSubscription
      message.ack()
    })
    let accept = false
    try {
      await runtime.startConsumer(route, {
        concurrency: 1, signal: AbortSignal.timeout(10_000),
        async deliver(encoded) {
          if (!accept) return 'retry'
          seen.add(encoded)
          return 'ack'
        },
      })
      await runtime.publish(route, payload, { delayMs: 0, signal: AbortSignal.timeout(10_000) })
      await waitFor(async () => forwarded, Boolean)
      const originalSource = {
        CloudPubSubDeadLetterSourceSubscription: settings.subscription,
        CloudPubSubDeadLetterSourceSubscriptionProject: settings.projectId,
      }
      await deadLetter.publishMessage({ data: Buffer.from('malformed'), attributes: originalSource })
      await deadLetter.publishMessage({ data: Buffer.from(payload), attributes: {
        ...originalSource, CloudPubSubDeadLetterSourceSubscription: 'foreign-subscription',
      } })
      await deadLetter.publishMessage({ data: Buffer.from(secondPayload), attributes: originalSource })
      accept = true
      const redriven = await waitFor(() => runtime.redrive?.(route, {
        limit: 4, signal: AbortSignal.timeout(15_000),
        isRecoverable: (encoded) => encoded === payload || encoded === secondPayload,
      }) ?? Promise.resolve(0), (moved) => moved > 0)
      expect(redriven).toBe(2)
      await waitFor(async () => seen.size, (count) => count >= 2)
      expect(seen).toEqual(new Set([payload, secondPayload]))
      const retained = new Set<string>()
      const inspection = client?.subscription(settings.deadLetterSubscription)
      if (!inspection) throw new Error('[internal] Emulator fixture is not available')
      inspection.on('message', (message) => {
        retained.add(message.data.toString('utf8') === 'malformed' ? 'malformed' : message.attributes.CloudPubSubDeadLetterSourceSubscription)
        message.ack()
      })
      try {
        await waitFor(async () => retained.size, (size) => size >= 2)
        expect(retained).toEqual(new Set(['malformed', 'foreign-subscription']))
      } finally {
        await inspection.close()
      }
    } finally {
      await observer.close()
      await runtime.close({ signal: AbortSignal.timeout(15_000) })
    }
  }, 40_000)
})
