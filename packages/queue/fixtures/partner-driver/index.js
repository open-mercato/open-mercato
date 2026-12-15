import path from 'node:path'
import { createQueue } from '@open-mercato/queue'
import { defineQueueDriver, QueueDriverError } from '@open-mercato/queue/driver'
import metadata from './package.json' with { type: 'json' }

export const queueDriver = defineQueueDriver({
  contractVersion: 1,
  edition: 'oss',
  packageVersion: metadata.version,
  prepareRoute({ queueName, settings }) {
    if (!settings || typeof settings.baseDir !== 'string' || !path.isAbsolute(settings.baseDir)) {
      throw new QueueDriverError('invalid_route')
    }
    const baseDir = path.resolve(settings.baseDir)
    return {
      settings: { baseDir, queueName },
      sourceIdentity: path.join(baseDir, queueName),
      deadLetterIdentity: path.join(baseDir, `${queueName}-dead-letter`),
      capabilities: {
        maxPayloadBytes: 64 * 1024, maxDelayMs: 60_000, leaseRenewal: false, abandonment: false,
        deadLetter: 'best-effort', statusMetrics: ['waiting'],
      },
    }
  },
  createDriver() {
    const producers = new Map()
    const consumers = new Set()
    function open(settings, name, concurrency = 1) {
      return createQueue(name, 'local', { baseDir: settings.baseDir, concurrency, pollInterval: 25 })
    }
    function producer(settings, name = settings.queueName) {
      const key = path.join(settings.baseDir, name)
      let queue = producers.get(key)
      if (!queue) {
        queue = open(settings, name)
        producers.set(key, queue)
      }
      return queue
    }
    return {
      async publish({ settings }, encoded, { delayMs, signal }) {
        signal.throwIfAborted()
        await producer(settings).enqueue({ encoded, attempt: 1 }, { delayMs })
      },
      async startConsumer({ settings }, { concurrency, signal, deliver }) {
        signal.throwIfAborted()
        const queue = open(settings, settings.queueName, concurrency)
        const stopped = Promise.withResolvers()
        let closing
        const close = () => {
          closing ??= queue.close().then(() => stopped.resolve())
          return closing
        }
        try {
          await queue.process(async ({ payload }) => {
            const result = await deliver(payload.encoded, payload.attempt)
            if (result === 'ack') return
            if (result === 'retry' && payload.attempt < 3) {
              await producer(settings).enqueue({ ...payload, attempt: payload.attempt + 1 })
            } else {
              await producer(settings, `${settings.queueName}-dead-letter`).enqueue(payload)
            }
          })
        } catch (error) {
          await close()
          throw error
        }
        const consumer = { stopped: stopped.promise, close }
        consumers.add(consumer)
        void consumer.stopped.then(() => consumers.delete(consumer))
        return consumer
      },
      async status({ settings }, { signal }) {
        signal.throwIfAborted()
        const { waiting } = await producer(settings).getJobCounts()
        return { waiting }
      },
      async close() {
        await Promise.all([...consumers].map((consumer) => consumer.close()))
        await Promise.all([...producers.values()].map((queue) => queue.close()))
      },
    }
  },
})
