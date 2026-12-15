import type { GetMessage } from 'amqplib'
import {
  defineQueueDriver,
  type QueueDriverConsumer,
  type QueueDriverContext,
  type QueueDriverRuntime,
} from '@open-mercato/queue/driver'
import packageMetadata from '../package.json' with { type: 'json' }
import { closeConnection, error, withAbort } from './connection'
import { openConsumer } from './consumer'
import { openPublisher, type Publisher } from './publisher'
import { prepareRabbitMQRoute, requireEnterprise, type RabbitMQSettings } from './settings'

function createDriver(context: QueueDriverContext<RabbitMQSettings>): QueueDriverRuntime<RabbitMQSettings> {
  requireEnterprise()
  const publishers = new Map<string, Promise<Publisher>>()
  const consumers = new Set<QueueDriverConsumer>()
  const operatorSessions = new Set<Publisher>()
  let closed = false

  function assertOpen() {
    if (closed) throw error()
  }

  async function publisher(sourceIdentity: string, settings: RabbitMQSettings, signal: AbortSignal): Promise<Publisher> {
    assertOpen()
    const existing = publishers.get(sourceIdentity)
    if (existing) {
      const session = await withAbort(signal, () => existing)
      if (session.isOpen()) return session
      if (publishers.get(sourceIdentity) === existing) publishers.delete(sourceIdentity)
      await closeConnection(session.connection, signal)
      return publisher(sourceIdentity, settings, signal)
    }
    const pending = openPublisher(settings, settings.urlEnv, context.timeoutMs, signal)
    publishers.set(sourceIdentity, pending)
    try {
      const session = await pending
      if (closed) {
        await closeConnection(session.connection, signal)
        throw error()
      }
      session.connection.on('close', () => {
        if (publishers.get(sourceIdentity) === pending) publishers.delete(sourceIdentity)
      })
      return session
    } catch (cause) {
      if (publishers.get(sourceIdentity) === pending) publishers.delete(sourceIdentity)
      throw cause
    }
  }

  return {
    async publish(route, encoded, { delayMs, signal }) {
      if (delayMs !== 0) throw error('unsupported_delay')
      if (Buffer.byteLength(encoded) > route.settings.maxPayloadBytes) throw error('payload_too_large')
      const session = await publisher(route.sourceIdentity, route.settings, signal)
      assertOpen()
      await session.send(route.settings.source, encoded, signal)
    },
    async startConsumer(route, options) {
      assertOpen()
      const consumer = await openConsumer(route.settings, context.timeoutMs, options)
      if (closed) {
        await consumer.close({ signal: AbortSignal.timeout(context.timeoutMs) })
        throw error()
      }
      consumers.add(consumer)
      void consumer.stopped.finally(() => consumers.delete(consumer))
      return consumer
    },
    async status(route, { signal }) {
      const session = await publisher(route.sourceIdentity, route.settings, signal)
      const { source, deadLetter } = route.settings
      const work = await withAbort(signal, () => session.channel.checkQueue(source))
      const dlq = await withAbort(signal, () => session.channel.checkQueue(deadLetter))
      return { ready: work.messageCount, deadLetterReady: dlq.messageCount, consumers: work.consumerCount }
    },
    async redrive(route, { signal, limit, isRecoverable, observeDelivery }) {
      assertOpen()
      const { source, deadLetter, operatorUrlEnv } = route.settings
      if (!operatorUrlEnv) throw error('unsupported_operation')
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw error('invalid_configuration')
      const session = await openPublisher(route.settings, operatorUrlEnv, context.timeoutMs, signal)
      operatorSessions.add(session)
      let moved = 0
      let quarantinedBytes = 0
      const quarantined: GetMessage[] = []
      try {
        assertOpen()
        for (let scanned = 0; scanned < limit * 4 && moved < limit && quarantinedBytes < 16 * 1024 * 1024; scanned += 1) {
          const message = await withAbort(signal, () => session.channel.get(deadLetter, { noAck: false }))
          if (!message) break
          const encoded = message.content.length <= route.settings.maxPayloadBytes ? message.content.toString('utf8') : null
          const progress = observeDelivery?.(encoded)
          if (encoded === null || !isRecoverable(encoded)) {
            progress?.leaveUnacknowledged()
            quarantined.push(message)
            quarantinedBytes += message.content.length
            continue
          }
          await session.send(source, encoded, signal, () => progress?.publishing('source'))
          progress?.accepted()
          await withAbort(signal, () => {
            progress?.requestRemoval()
            session.channel.ack(message)
            progress?.removalRequestCompleted()
          })
          moved += 1
        }
        await withAbort(signal, () => {
          for (const message of quarantined) session.channel.nack(message, false, true)
          return session.channel.checkQueue(deadLetter)
        })
        return moved
      } finally {
        operatorSessions.delete(session)
        await closeConnection(session.connection, signal)
      }
    },
    async close({ signal }) {
      closed = true
      const sessions = Array.from(publishers.values())
      publishers.clear()
      const active = Array.from(consumers)
      const results = await Promise.allSettled([
        ...active.map((consumer) => consumer.close({ signal })),
        ...Array.from(operatorSessions, (session) => closeConnection(session.connection, signal)),
        ...sessions.map(async (pending) => {
          const session = await withAbort(signal, () => pending)
          await closeConnection(session.connection, signal)
        }),
      ])
      if (results.some((result) => result.status === 'rejected')) throw error()
    },
  }
}

export const queueDriver = defineQueueDriver({
  contractVersion: 1,
  edition: 'enterprise',
  packageVersion: packageMetadata.version,
  prepareRoute: prepareRabbitMQRoute,
  createDriver,
})
