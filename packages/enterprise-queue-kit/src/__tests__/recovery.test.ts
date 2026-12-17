/// <reference types="jest" />

import { EventEmitter } from 'node:events'
import type { QueueDriverConsumerOptions, QueueDriverDefinition, QueueRedriveDelivery, QueueRedriveOptions } from '@open-mercato/queue/driver'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { queueDriver as azure } from '../../../enterprise-queue-azure-storage/src'
import { queueDriver as pubsub } from '../../../enterprise-queue-gcp-pubsub/src'
import { queueDriver as rabbit } from '../../../enterprise-queue-rabbitmq/src'
import { queueDriver as sqs } from '../../../enterprise-queue-sqs/src'
import { createPollingLease } from '..'

const queueName = 'fixture'
const region = 'eu-central-1'
const projectId = 'mercato-test'
const sqsUrl = (queue: string) => `https://sqs.${region}.amazonaws.com/123456789012/${queue}`
const arn = (queue: string) => `arn:aws:sqs:${region}:123456789012:${queue}`
const body = (id: string) => JSON.stringify({ id })
const receipt = (id: string, attempt = 1) => ({ id, handle: `${id}-${attempt}`, attempt, text: body(id) })
const originalEnv = process.env
let broker: ReturnType<typeof mockBroker>

function mockBroker() {
  const dead = [receipt('first-job'), receipt('second-job')]
  const work: typeof dead = []
  const pending = Promise.withResolvers<void>()
  const publishing = Promise.withResolvers<void>()
  const renewing = Promise.withResolvers<void>()
  const renewal = Promise.withResolvers<void>()
  const publish = jest.fn(async (_queue: string, text: string, _delay?: number, _ttl?: number, signal?: AbortSignal) => {
    if (text !== body('second-job')) return
    publishing.resolve()
    if (broker.failure === 'publish') throw new Error('test lost response')
    if (broker.failure === 'timeout') {
      if (!signal) await pending.promise
      else await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
  })
  const remove = jest.fn((_queue: string, handle: string) => {
    if (handle === 'second-job-1' && broker.failure === 'remove') throw new Error('test removal failed')
  })
  const renew = jest.fn(async () => {
    renewing.resolve()
    await renewal.promise
  })
  const take = (queue: string) => {
    if (queue === 'dead' && broker.failure === 'before' && dead[0]?.id === 'second-job') {
      throw new Error('test receive failed')
    }
    return (queue === 'dead' ? dead : work).shift()
  }
  async function poll(queue: string, signal: AbortSignal) {
    const message = take(queue)
    if (message || queue === 'dead' || signal.aborted) return message
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return undefined
  }
  return {
    dead, work, publish, remove, renew, take, poll, pending, publishing, renewing, renewal,
    failure: undefined as 'before' | 'publish' | 'remove' | 'timeout' | undefined,
  }
}

jest.mock('@aws-sdk/client-sqs', () => {
  const command = (kind: string) => class {
    readonly kind = kind
    constructor(readonly input: Record<string, unknown>) {}
  }
  return {
    GetQueueAttributesCommand: command('attributes'),
    ReceiveMessageCommand: command('receive'),
    SendMessageCommand: command('publish'),
    DeleteMessageCommand: command('remove'),
    ChangeMessageVisibilityCommand: command('renew'),
    SQSClient: class {
      async send({ kind, input }: { kind: string; input: Record<string, unknown> }, { abortSignal }: { abortSignal: AbortSignal }) {
        const queue = String(input.QueueUrl).split('/').at(-1) ?? ''
        if (kind === 'attributes') {
          return { Attributes: {
            QueueArn: arn(queue), MessageRetentionPeriod: queue === 'work' ? '345600' : '1209600',
            RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn('dead'), maxReceiveCount: 3 }),
          } }
        }
        if (kind === 'receive') {
          const message = await broker.poll(queue, abortSignal)
          return { Messages: message ? [{
            Body: message.text, ReceiptHandle: message.handle,
            Attributes: { ApproximateReceiveCount: String(message.attempt) },
          }] : [] }
        }
        if (kind === 'publish') {
          await broker.publish(queue, String(input.MessageBody), Number(input.DelaySeconds), undefined, abortSignal)
          return { MessageId: 'published-id' }
        }
        if (kind === 'remove') broker.remove(queue, String(input.ReceiptHandle))
        if (kind === 'renew') await broker.renew()
        return {}
      }
      destroy() {}
    },
  }
})

jest.mock('@azure/storage-queue', () => ({
  QueueServiceClient: class {
    url = 'http://127.0.0.1:10001/devstoreaccount1'
    static fromConnectionString() { return new this() }
    getQueueClient(queue: string) {
      return {
        getProperties: async () => ({}),
        receiveMessages: async ({ abortSignal }: { abortSignal: AbortSignal }) => {
          const message = await broker.poll(queue, abortSignal)
          return { receivedMessageItems: message ? [{
            messageId: message.id, popReceipt: message.handle, dequeueCount: message.attempt,
            messageText: Buffer.from(message.text).toString('base64'),
          }] : [] }
        },
        sendMessage: async (wire: string, options: { visibilityTimeout: number; messageTimeToLive: number; abortSignal: AbortSignal }) => {
          await broker.publish(queue, Buffer.from(wire, 'base64').toString('utf8'),
            options.visibilityTimeout, options.messageTimeToLive, options.abortSignal)
          return { messageId: 'published-id' }
        },
        deleteMessage: async (_messageId: string, handle: string) => broker.remove(queue, handle),
        updateMessage: async () => {
          await broker.renew()
          return { popReceipt: 'rotated-receipt' }
        },
      }
    }
  },
}))

jest.mock('amqplib', () => ({
  connect: async () => Object.assign(new EventEmitter(), {
    connection: { serverProperties: { version: '4.3.0' }, stream: { destroy() {} } },
    close: async () => undefined,
    createConfirmChannel: async () => Object.assign(new EventEmitter(), {
      assertQueue: async () => ({}),
      checkQueue: async () => ({}),
      get: async () => {
        const message = broker.take('dead')
        return message ? { content: Buffer.from(message.text), handle: message.handle } : false
      },
      sendToQueue(queue: string, data: Buffer, _options: unknown, confirm: (failure: boolean) => void) {
        void broker.publish(queue, data.toString('utf8')).then(() => confirm(false), () => confirm(true))
        return true
      },
      ack: (message: { handle: string }) => broker.remove('dead', message.handle),
      nack: jest.fn(),
    }),
  }),
}))

jest.mock('@google-cloud/pubsub', () => ({
  Duration: { from: () => ({}) },
  SubscriptionCloseBehaviors: {},
  PubSub: class {
    topic() {
      return { publishMessage: async ({ data }: { data: Buffer }) => broker.publish('work', data.toString('utf8')) }
    }
    subscription() {
      const sub = Object.assign(new EventEmitter(), {
        getMetadata: async () => [{ topic: `projects/${projectId}/topics/dead` }],
        close: async () => undefined,
      })
      const deliver = () => {
        try {
          const message = broker.take('dead')
          if (!message) return
          sub.emit('message', {
            data: Buffer.from(message.text), received: Date.now(),
            attributes: { CloudPubSubDeadLetterSourceSubscription: `projects/${projectId}/subscriptions/work-sub` },
            ack: () => {
              broker.remove('dead', message.handle)
              queueMicrotask(deliver)
            },
          })
        } catch (error) {
          sub.emit('error', error)
        }
      }
      sub.on('newListener', (event) => {
        if (event === 'message') queueMicrotask(deliver)
      })
      return sub
    }
    async close() {}
  },
}))

const azureSettings = {
  endpoint: 'http://127.0.0.1:10001/devstoreaccount1',
  source: 'work', deadLetter: 'dead', quarantine: 'quarantine', visibilitySeconds: 5, maxAttempts: 1,
}
const sqsSettings = {
  region, source: sqsUrl('work'), deadLetter: sqsUrl('dead'), quarantine: sqsUrl('quarantine'), visibilitySeconds: 5,
}

async function start<Settings>(definition: QueueDriverDefinition<Settings>, settings: unknown) {
  const route = definition.prepareRoute({ queueName, settings })
  const signal = AbortSignal.timeout(4_000)
  const driver = await definition.createDriver({ routes: new Map([[queueName, route]]), signal, timeoutMs: 2000 })
  if (!driver.redrive) throw new Error('[internal] Missing redrive')
  const redrive = driver.redrive
  return {
    capabilities: route.capabilities,
    close: () => driver.close({ signal: AbortSignal.timeout(2000) }),
    signal,
    redrive: (options: QueueRedriveOptions) => redrive(route, options),
    startConsumer: (options: QueueDriverConsumerOptions) => driver.startConsumer(route, options),
    publish: (encoded: string, delayMs: number) => driver.publish(route, encoded, { delayMs, signal }),
  }
}

const providers = [
  ['Azure', () => start(azure, azureSettings)],
  ['SQS', () => start(sqs, sqsSettings)],
  ['RabbitMQ', () => start(rabbit, {
    broker: 'amqps://queue.example.test/%2F', source: 'work', deadLetter: 'dead',
    urlEnv: 'RABBITMQ_URL', operatorUrlEnv: 'RABBITMQ_OPERATOR_URL',
  })],
  ['Pub/Sub', () => start(pubsub, {
    projectId, topic: 'work', subscription: 'work-sub', deadLetterTopic: 'dead', deadLetterSubscription: 'dead-sub',
  })],
] as const

beforeEach(() => {
  process.env = {
    ...originalEnv,
    OM_ENABLE_ENTERPRISE_MODULES: 'true',
    OM_QUEUE_AZURITE_CONNECTION_STRING: 'test-fixture',
    RABBITMQ_OPERATOR_URL: 'amqps://fixture:test@queue.example.test/%2F',
    PUBSUB_EMULATOR_HOST: '127.0.0.1:8085',
  }
  broker = mockBroker()
})
afterEach(() => {
  jest.restoreAllMocks()
  process.env = originalEnv
})

describe.each(providers)('%s redrive', (_provider, startDriver) => {
  test.each(['before', 'publish', 'remove', 'timeout', undefined] as const)(
    'reports exactly the progress observed through %s',
    async (failure) => {
      broker.failure = failure
      const { redrive, close, signal } = await startDriver()
      const cancel = new AbortController()
      const events: string[] = []
      const observeDelivery = (encoded: string | null): QueueRedriveDelivery => {
        const id = encoded && JSON.parse(encoded).id
        events.push(`observe:${id}`)
        return {
          publishing: (destination) => { events.push(`publish:${id}:${destination}`) },
          accepted: () => { events.push(`accept:${id}`) },
          requestRemoval: () => { events.push(`remove:${id}`) },
          removalRequestCompleted: () => { events.push(`removed:${id}`) },
          leaveUnacknowledged: () => { events.push(`retain:${id}`) },
        }
      }
      try {
        const result = redrive({
          signal: AbortSignal.any([signal, cancel.signal]), limit: 2, isRecoverable: () => true, observeDelivery,
        })
        if (failure === 'timeout') {
          const rejected = expect(result).rejects.toBeDefined()
          await broker.publishing.promise
          cancel.abort()
          await rejected
        } else if (failure) {
          await expect(result).rejects.toBeDefined()
        } else {
          await expect(result).resolves.toBe(2)
        }
        expect(events.slice(0, 5)).toEqual([
          'observe:first-job', 'publish:first-job:source', 'accept:first-job', 'remove:first-job', 'removed:first-job',
        ])
        if (failure === 'before') {
          expect(events.slice(5)).toEqual([])
        } else {
          expect(events.slice(5, 7)).toEqual(['observe:second-job', 'publish:second-job:source'])
          expect(events.includes('accept:second-job')).toBe(failure === 'remove' || failure === undefined)
          expect(events.includes('remove:second-job')).toBe(failure === 'remove' || failure === undefined)
        }
        expect(broker.publish.mock.calls.map(([, text]) => JSON.parse(text).id))
          .toEqual(failure === 'before' ? ['first-job'] : ['first-job', 'second-job'])
      } finally {
        broker.pending.resolve()
        await close()
        if (failure === 'timeout') expect(broker.remove.mock.calls).toEqual([['dead', 'first-job-1']])
      }
    },
  )

  it('republishes the same app job ID after an ambiguous send', async () => {
    const { redrive, close, signal } = await startDriver()
    broker.dead.shift()
    broker.failure = 'publish'
    const options = { signal, limit: 1, isRecoverable: () => true }
    try {
      await expect(redrive(options)).rejects.toBeDefined()
      expect(broker.remove).not.toHaveBeenCalled()
      broker.failure = undefined
      broker.dead.push(receipt('second-job', 2))
      await expect(redrive(options)).resolves.toBe(1)
      expect(broker.publish.mock.calls.map(([, text]) => text)).toEqual([body('second-job'), body('second-job')])
    } finally {
      await close()
    }
  })

  it('records acceptance when cancellation wins before the second removal request', async () => {
    const { redrive, close, signal } = await startDriver()
    const cancel = new AbortController()
    const accepted = jest.fn()
    try {
      await expect(redrive({
        signal: AbortSignal.any([signal, cancel.signal]),
        limit: 2,
        isRecoverable: () => true,
        observeDelivery: (encoded) => ({
          publishing: jest.fn(), requestRemoval: jest.fn(), removalRequestCompleted: jest.fn(),
          leaveUnacknowledged: jest.fn(),
          accepted: () => {
            accepted(encoded)
            if (encoded === body('second-job')) cancel.abort()
          },
        }),
      })).rejects.toBeDefined()
      expect(accepted.mock.calls).toEqual([[body('first-job')], [body('second-job')]])
      expect(broker.remove.mock.calls).toEqual([['dead', 'first-job-1']])
    } finally {
      await close()
    }
  })

  it('keeps invalid messages out of source', async () => {
    const { redrive, close, signal } = await startDriver()
    const observation = {
      publishing: jest.fn(), accepted: jest.fn(), requestRemoval: jest.fn(),
      removalRequestCompleted: jest.fn(), leaveUnacknowledged: jest.fn(),
    }
    broker.dead.splice(1)
    try {
      await expect(redrive({
        signal, limit: 1, isRecoverable: () => false, observeDelivery: () => observation,
      })).resolves.toBe(0)
      if (_provider === 'Azure' || _provider === 'SQS') {
        expect(observation.publishing).toHaveBeenCalledWith('quarantine')
        expect(observation.accepted).toHaveBeenCalledTimes(1)
        expect(observation.removalRequestCompleted).toHaveBeenCalledTimes(1)
      } else {
        expect(broker.publish).not.toHaveBeenCalled()
        expect(broker.remove).not.toHaveBeenCalled()
        expect(observation.leaveUnacknowledged).toHaveBeenCalledTimes(1)
      }
    } finally {
      await close()
    }
  })
})

describe.each(providers.slice(0, 2))('%s polling', (_provider, startDriver) => {
  it('records acceptance but fences removal if visibility expires during redrive publication', async () => {
    const { redrive, close, signal } = await startDriver()
    const progress = {
      publishing: jest.fn(), accepted: jest.fn(), requestRemoval: jest.fn(),
      removalRequestCompleted: jest.fn(), leaveUnacknowledged: jest.fn(),
    }
    let now = 0
    jest.spyOn(performance, 'now').mockImplementation(() => now)
    broker.publish.mockImplementationOnce(async () => { now += 5001 })
    try {
      await expect(redrive({
        signal, limit: 1, isRecoverable: () => true, observeDelivery: () => progress,
      })).rejects.toMatchObject({ code: 'timeout' })
      expect(progress.accepted).toHaveBeenCalledTimes(1)
      expect(progress.requestRemoval).not.toHaveBeenCalled()
      expect(broker.remove).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  test.each(['ack', 'quarantine'] as const)('fences a stalled %s after a fresh receipt is settled', async (disposition) => {
    const { startConsumer, close, signal } = await startDriver()
    const received = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const freshRemoved = Promise.withResolvers<void>()
    const effects = new Set<string>()
    const reportError = jest.fn()
    const unregister = registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })
    let now = 0
    jest.spyOn(performance, 'now').mockImplementation(() => now)
    broker.remove.mockImplementation(() => freshRemoved.resolve())
    broker.work.push(receipt('stable-job'))
    const first = await startConsumer({
      signal, concurrency: 1, deliver: async (encoded) => {
        effects.add(JSON.parse(encoded).id)
        received.resolve()
        await release.promise
        return disposition
      },
    })
    try {
      await received.promise
      now += 5001
      broker.work.push(receipt('stable-job', 2))
      await startConsumer({
        signal, concurrency: 1, deliver: async (encoded) => {
          effects.add(JSON.parse(encoded).id)
          return 'ack'
        },
      })
      await freshRemoved.promise
      release.resolve()
      await first.close({ signal })
      expect(broker.remove.mock.calls).toEqual([['work', 'stable-job-2']])
      expect(broker.publish).not.toHaveBeenCalled()
      expect([...effects]).toEqual(['stable-job'])
      expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ code: 'timeout' }),
        expect.objectContaining({ code: 'queue.polling_lease_lost' }))
    } finally {
      release.resolve()
      await close()
      unregister()
    }
  })

  it('fences settlement when shutdown races an in-flight renewal', async () => {
    const { startConsumer, close, signal } = await startDriver()
    const handler = Promise.withResolvers<'ack'>()
    broker.work.push(receipt('shutdown-job'))
    const consumer = await startConsumer({ signal, concurrency: 1, deliver: () => handler.promise })
    try {
      await broker.renewing.promise
      const shutdown = new AbortController()
      const closing = consumer.close({ signal: shutdown.signal })
      shutdown.abort()
      await expect(closing).rejects.toMatchObject({ code: 'timeout' })
      broker.renewal.resolve()
      handler.resolve('ack')
      await consumer.stopped
      expect(broker.remove).not.toHaveBeenCalled()
    } finally {
      broker.renewal.resolve()
      handler.resolve('ack')
      await close()
    }
  })

  it('skips recovery and settlement after a renewal failure', async () => {
    const { startConsumer, close, signal } = await startDriver()
    const handler = Promise.withResolvers<'quarantine'>()
    broker.work.push(receipt('lost-job'))
    const consumer = await startConsumer({ signal, concurrency: 1, deliver: () => handler.promise })
    try {
      await broker.renewing.promise
      broker.renewal.reject(new Error('test renewal failed'))
      // The SDK rejection is processed before the handler supplies its disposition.
      await new Promise<void>((resolve) => setImmediate(resolve))
      handler.resolve('quarantine')
      await consumer.close({ signal })
      expect(broker.publish).not.toHaveBeenCalled()
      expect(broker.remove).not.toHaveBeenCalled()
    } finally {
      broker.renewal.resolve()
      handler.resolve('quarantine')
      await close()
    }
  })
})

it('uses the renewed Azure pop receipt after a successful renewal', async () => {
  const { startConsumer, close, signal } = await start(azure, azureSettings)
  const handler = Promise.withResolvers<'ack'>()
  broker.work.push(receipt('rotated-job'))
  const consumer = await startConsumer({ signal, concurrency: 1, deliver: () => handler.promise })
  try {
    await broker.renewing.promise
    broker.renewal.resolve()
    handler.resolve('ack')
    await consumer.close({ signal })
    expect(broker.remove.mock.calls).toEqual([['work', 'rotated-receipt']])
  } finally {
    broker.renewal.resolve()
    handler.resolve('ack')
    await close()
  }
})

it('advertises Azure whole-second delay and keeps its TTL separate from eligibility', async () => {
  const { publish, close, capabilities } = await start(azure, { ...azureSettings, ttlSeconds: 86400 })
  try {
    expect(capabilities).toMatchObject({ delayGranularityMs: 1000, maxDelayMs: 86_399_000 })
    await publish('{}', 1)
    await publish('{}', 1000)
    await publish('{}', capabilities.maxDelayMs)
    expect(broker.publish.mock.calls.map(([, , seconds, ttl]) => [seconds, ttl])).toEqual([
      [1, 86400], [1, 86400], [86399, 86400],
    ])
  } finally {
    await close()
  }
})

it('bounds a renewal that ignores cancellation and never revives it after the receipt deadline', async () => {
  const lease = createPollingLease(new AbortController().signal, performance.now(), 40)
  const outstanding = Promise.withResolvers<void>()
  const renew = jest.fn(() => outstanding.promise)
  await lease.renew(renew)
  expect(renew.mock.calls).toHaveLength(1)
  outstanding.resolve()
  expect(lease.isValid()).toBe(false)
  expect(() => lease.operation()).toThrow(expect.objectContaining({ code: 'timeout' }))
})
