import type { DequeuedMessageItem, QueueClient, QueueServiceClient } from '@azure/storage-queue'
import {
  createPollingLease, operationSignal, requireEnterpriseQueue, resourceIdentity, startPollingConsumer, withRenewingLease,
} from '@open-mercato/enterprise-queue-kit'
import { QueueDriverError, defineQueueDriver } from '@open-mercato/queue/driver'
import { z } from 'zod'
import metadata from '../package.json' with { type: 'json' }

const queueName = z.string().min(3).max(63).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const maxPayloadBytes = 49_152
const delayGranularityMs = 1000
const profileSchema = z.object({
  endpoint: z.url(),
  source: queueName,
  deadLetter: queueName,
  quarantine: queueName,
  visibilitySeconds: z.number().int().min(5).max(300).default(30),
  maxAttempts: z.number().int().min(1).max(100).default(5),
  ttlSeconds: z.number().int().min(86_400).max(604_800).default(345_600),
}).strict()
type Settings = z.output<typeof profileSchema>
type Receipt = { message: DequeuedMessageItem; requestedAt: number }

function accountEndpoint(raw: string): { url: string; emulator: boolean } {
  const parsed = new URL(raw)
  const emulator = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1'
    && Boolean(parsed.port) && parsed.pathname === '/devstoreaccount1'
  const azure = parsed.protocol === 'https:' && !parsed.port && parsed.pathname === '/'
    && /^[a-z0-9]{3,24}\.queue\.core\.windows\.net$/.test(parsed.hostname)
  if ((!emulator && !azure) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new QueueDriverError('invalid_route')
  }
  return { url: emulator ? parsed.href : parsed.origin, emulator }
}

function toWire(encoded: string) {
  return Buffer.from(encoded, 'utf8').toString('base64')
}

function fromWire(encoded: string) {
  const value = Buffer.from(encoded, 'base64')
  return value.toString('base64') === encoded ? value.toString('utf8') : ''
}

export const queueDriver = defineQueueDriver<Settings>({
  edition: 'enterprise',
  contractVersion: 1,
  packageVersion: metadata.version,
  prepareRoute({ settings: raw }) {
    const settings = profileSchema.parse(raw)
    const { url } = accountEndpoint(settings.endpoint)
    return {
      settings: { ...settings, endpoint: url },
      sourceIdentity: resourceIdentity('azure-storage-queue', url, settings.source),
      deadLetterIdentity: resourceIdentity('azure-storage-queue', url, settings.deadLetter),
      exclusiveIdentities: [resourceIdentity('azure-storage-queue', url, settings.quarantine)],
      capabilities: {
        maxPayloadBytes,
        maxDelayMs: (settings.ttlSeconds - 1) * delayGranularityMs,
        delayGranularityMs,
        leaseRenewal: true,
        abandonment: false,
        deadLetter: 'best-effort',
        statusMetrics: ['approximateMessages'],
      },
    }
  },
  async createDriver({ routes, signal, timeoutMs }) {
    requireEnterpriseQueue()
    const { QueueServiceClient } = await import('@azure/storage-queue')
    const services = new Map<string, QueueServiceClient>()
    const consumers = new Set<ReturnType<typeof startPollingConsumer<Receipt>>>()

    for (const { settings } of routes.values()) {
      const { url, emulator } = accountEndpoint(settings.endpoint)
      if (services.has(url)) continue
      if (emulator) {
        const value = process.env.OM_QUEUE_AZURITE_CONNECTION_STRING
        if (!value) throw new QueueDriverError('unavailable')
        const client = QueueServiceClient.fromConnectionString(value, { retryOptions: { maxTries: 1 } })
        if (client.url.replace(/\/$/, '') !== url) throw new QueueDriverError('invalid_route')
        services.set(url, client)
      } else {
        const { DefaultAzureCredential } = await import('@azure/identity')
        services.set(url, new QueueServiceClient(url, new DefaultAzureCredential(), { retryOptions: { maxTries: 1 } }))
      }
    }

    function client(settings: Settings, name: string): QueueClient {
      const service = services.get(settings.endpoint)
      if (!service) throw new QueueDriverError('not_ready')
      return service.getQueueClient(name)
    }
    const transportOptions = (parent: AbortSignal) => ({ abortSignal: operationSignal(parent, timeoutMs) })

    await Promise.all([...routes.values()].flatMap(({ settings }) => (
      [settings.source, settings.deadLetter, settings.quarantine].map((queue) =>
        client(settings, queue).getProperties(transportOptions(signal)),
      )
    )))

    const send = async (queue: QueueClient, wire: string, settings: Settings, delayMs: number, signal: AbortSignal) => {
      try {
        const result = await queue.sendMessage(wire, {
          ...transportOptions(signal),
          visibilityTimeout: Math.ceil(delayMs / delayGranularityMs),
          messageTimeToLive: settings.ttlSeconds,
        })
        if (!result.messageId) throw new QueueDriverError('publish_uncertain')
      } catch {
        throw new QueueDriverError('publish_uncertain')
      }
    }

    const receive = async (queue: QueueClient, settings: Settings, signal: AbortSignal): Promise<Receipt | undefined> => {
      const requestedAt = performance.now()
      const message = (await queue.receiveMessages({
        ...transportOptions(signal), numberOfMessages: 1, visibilityTimeout: settings.visibilitySeconds,
      })).receivedMessageItems[0]
      return message && { message, requestedAt }
    }

    return {
      publish: ({ settings }, encoded, { delayMs, signal }) =>
        send(client(settings, settings.source), toWire(encoded), settings, delayMs, signal),
      async startConsumer({ settings }, options) {
        const queue = client(settings, settings.source)
        await queue.getProperties(transportOptions(options.signal))
        const consumer = startPollingConsumer(options, {
          idleDelayMs: 400,
          receive: (signal) => receive(queue, settings, signal),
          async process({ message: delivery, requestedAt }, signal) {
            let receipt = delivery.popReceipt
            const visibilityMs = settings.visibilitySeconds * 1000
            const lease = createPollingLease(signal, requestedAt, visibilityMs)
            const handled = await withRenewingLease(signal, Math.floor(visibilityMs / 3),
              async (signal) => {
                const updated = await queue.updateMessage(
                  delivery.messageId, receipt, undefined, settings.visibilitySeconds, transportOptions(signal),
                )
                if (!updated.popReceipt) throw new QueueDriverError('unavailable')
                receipt = updated.popReceipt
              },
              async (isLeaseValid) => {
                if (!isLeaseValid()) return false
                const disposition = await options.deliver(fromWire(delivery.messageText), delivery.dequeueCount)
                if (!isLeaseValid() || (disposition === 'retry' && delivery.dequeueCount < settings.maxAttempts)) return false
                if (disposition !== 'ack') {
                  const recovery = disposition === 'quarantine' ? settings.quarantine : settings.deadLetter
                  await send(client(settings, recovery), delivery.messageText, settings, 0, lease.operation())
                }
                return true
              },
              lease,
            )
            if (handled.valid && handled.result) {
              await queue.deleteMessage(delivery.messageId, receipt, transportOptions(lease.operation()))
            }
          },
        })
        consumers.add(consumer)
        return consumer
      },
      async status({ settings }, { signal }) {
        const properties = await client(settings, settings.source).getProperties(transportOptions(signal))
        return { approximateMessages: properties.approximateMessagesCount ?? null }
      },
      async redrive({ settings }, { limit, signal, isRecoverable, observeDelivery }) {
        let moved = 0
        const deadLetter = client(settings, settings.deadLetter)
        for (let count = 0; count < limit; count++) {
          signal.throwIfAborted()
          const receipt = await receive(deadLetter, settings, signal)
          if (!receipt) break
          const { message: delivery, requestedAt } = receipt
          const body = fromWire(delivery.messageText)
          const progress = observeDelivery?.(body)
          const recoverable = isRecoverable(body)
          const destination = recoverable ? settings.source : settings.quarantine
          const destinationQueue = client(settings, destination)
          const lease = createPollingLease(signal, requestedAt, settings.visibilitySeconds * 1000)
          const publishSignal = lease.operation()
          progress?.publishing(recoverable ? 'source' : 'quarantine')
          await send(destinationQueue, delivery.messageText, settings, 0, publishSignal)
          progress?.accepted()
          const removalOptions = transportOptions(lease.operation())
          progress?.requestRemoval()
          await deadLetter.deleteMessage(delivery.messageId, delivery.popReceipt, removalOptions)
          progress?.removalRequestCompleted()
          if (recoverable) moved++
        }
        return moved
      },
      async close(options) {
        await Promise.all([...consumers].map((consumer) => consumer.close(options)))
        consumers.clear()
        services.clear()
      },
    }
  },
})
