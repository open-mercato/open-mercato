import { randomUUID } from 'node:crypto'
import type { ChannelModel, ConfirmChannel } from 'amqplib'
import { closeConnection, connectRoute, error, silenceChannelErrors, verifyTopology, withAbort } from './connection'
import type { RabbitMQSettings } from './settings'

export type Publisher = {
  connection: ChannelModel
  channel: ConfirmChannel
  isOpen(): boolean
  send(queue: string, encoded: string, signal: AbortSignal, onAttempt?: () => void): Promise<void>
}

export async function openPublisher(
  settings: RabbitMQSettings,
  secretEnv: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Publisher> {
  const connection = await connectRoute(settings, secretEnv, timeoutMs, signal)
  try {
    const channel = await withAbort(signal, () => connection.createConfirmChannel())
    silenceChannelErrors(channel)
    let open = true
    let writable = true
    const returned = new Map<string, () => void>()
    channel.on('return', (message) => {
      const id = message.properties.messageId
      if (id) returned.get(id)?.()
    })
    channel.on('drain', () => { writable = true })
    channel.on('close', () => { open = false })
    await withAbort(signal, () => verifyTopology(channel, settings))
    return {
      connection,
      channel,
      isOpen: () => open,
      async send(queue, encoded, publishSignal, onAttempt) {
        if (!open || !writable || returned.size >= 64) throw error()
        const messageId = randomUUID()
        try {
          await withAbort(publishSignal, () => new Promise<void>((resolve, reject) => {
            returned.set(messageId, () => reject(error()))
            onAttempt?.()
            writable = channel.sendToQueue(queue, Buffer.from(encoded), {
              contentType: 'application/json',
              mandatory: true,
              messageId,
              persistent: true,
            }, (failure) => {
              if (failure) reject(error('publish_uncertain'))
              else resolve()
            })
          }), 'publish_uncertain')
        } finally {
          returned.delete(messageId)
          if (publishSignal.aborted) await closeConnection(connection, publishSignal)
        }
      },
    }
  } catch (cause) {
    await closeConnection(connection, signal)
    throw cause
  }
}
