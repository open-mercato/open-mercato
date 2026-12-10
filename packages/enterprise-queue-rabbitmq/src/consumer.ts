import type { Channel, ConsumeMessage } from 'amqplib'
import type { QueueDriverConsumer, QueueDriverConsumerOptions } from '@open-mercato/queue/driver'
import { closeConnection, connectRoute, error, silenceChannelErrors, verifyTopology, withAbort } from './connection'
import type { RabbitMQSettings } from './settings'

function deliveryAttempt(message: ConsumeMessage): number {
  const headers = message.properties.headers
  const acquisition = headers?.['x-acquired-count'] ?? headers?.['x-delivery-count']
  return typeof acquisition === 'number' && Number.isSafeInteger(acquisition) && acquisition >= 0
    ? acquisition + 1
    : message.fields.redelivered ? 2 : 1
}

export async function openConsumer(
  settings: RabbitMQSettings,
  timeoutMs: number,
  options: QueueDriverConsumerOptions,
): Promise<QueueDriverConsumer> {
  const { signal, concurrency } = options
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 20) {
    throw error('invalid_configuration')
  }
  const connection = await connectRoute(settings, settings.consumerUrlEnv ?? settings.urlEnv, timeoutMs, signal)
  try {
    const channel = await withAbort(signal, () => connection.createChannel())
    silenceChannelErrors(channel)
    const stopped = Promise.withResolvers<void>()
    const inFlight = new Set<Promise<void>>()
    let channelOpen = true
    let closing: Promise<void> | undefined
    let acceptsDeliveries = true

    function stop() {
      if (!channelOpen) return
      channelOpen = false
      acceptsDeliveries = false
      stopped.resolve()
      void closeConnection(connection, AbortSignal.timeout(timeoutMs))
    }
    channel.on('close', stop)
    connection.on('close', stop)

    async function process(message: ConsumeMessage) {
      try {
        const disposition = message.content.length > settings.maxPayloadBytes
          ? 'quarantine'
          : await options.deliver(message.content.toString('utf8'), deliveryAttempt(message))
        if (channelOpen) settle(channel, message, disposition, acceptsDeliveries)
      } catch {
        if (!channelOpen) return
        stop()
      }
    }

    await withAbort(signal, () => verifyTopology(channel, settings))
    await withAbort(signal, () => channel.prefetch(concurrency))
    const { consumerTag } = await withAbort(signal, () => channel.consume(settings.source, (message) => {
      if (!message) {
        stop()
      } else if (!acceptsDeliveries) {
        if (channelOpen) channel.nack(message, false, true)
      } else {
        const task = process(message)
        inFlight.add(task)
        void task.finally(() => inFlight.delete(task))
      }
    }, { noAck: false }))

    return {
      stopped: stopped.promise,
      close({ signal: closeSignal }) {
        acceptsDeliveries = false
        closing ??= (async () => {
          try {
            if (channelOpen) {
              await withAbort(closeSignal, () => channel.cancel(consumerTag))
              await withAbort(closeSignal, () => Promise.all(inFlight))
            }
          } finally {
            await closeConnection(connection, closeSignal)
            channelOpen = false
            stopped.resolve()
          }
        })()
        return closing
      },
    }
  } catch (cause) {
    await closeConnection(connection, signal)
    throw cause
  }
}

function settle(
  channel: Channel,
  message: ConsumeMessage,
  disposition: 'ack' | 'retry' | 'quarantine',
  acceptsDeliveries: boolean,
): void {
  if (disposition === 'ack') {
    channel.ack(message)
  } else if (disposition === 'quarantine') {
    channel.reject(message, false)
  } else if (acceptsDeliveries) {
    channel.reject(message, true)
  } else {
    channel.nack(message, false, true)
  }
}
