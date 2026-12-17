import type { Message, SQSClient } from '@aws-sdk/client-sqs'
import {
  createPollingLease, operationSignal, requireEnterpriseQueue, resourceIdentity, startPollingConsumer, withRenewingLease,
} from '@open-mercato/enterprise-queue-kit'
import { QueueDriverError, defineQueueDriver } from '@open-mercato/queue/driver'
import { z } from 'zod'
import metadata from '../package.json' with { type: 'json' }

const metrics = ['waiting', 'active', 'delayed'] as const
const maxPayloadBytes = 256 * 1024
const maxDelaySeconds = 900
const delayGranularityMs = 1000
const minDeadLetterRetentionSeconds = 86_400
const routeSchema = z.object({
  region: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/),
  source: z.url(),
  deadLetter: z.url(),
  quarantine: z.url(),
  visibilitySeconds: z.number().int().min(5).max(300).default(30),
  waitSeconds: z.number().int().min(1).max(20).default(10),
}).strict()
type Settings = z.output<typeof routeSchema>
type SqsSdk = typeof import('@aws-sdk/client-sqs')
type Receipt = { message: Message; requestedAt: number }

function queueAddress(raw: string, region: string) {
  const url = new URL(raw)
  const path = /^\/(\d{12})\/([a-zA-Z0-9_-]{1,80})$/.exec(url.pathname)
  const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'
  const local = url.hostname === '127.0.0.1' && url.protocol === 'http:' && !!url.port
  const aws = url.hostname === `sqs.${region}.${suffix}` && url.protocol === 'https:' && !url.port
  if (!path || url.username || url.password || url.hash || url.search || (!local && !aws)) {
    throw new QueueDriverError('invalid_route')
  }
  return {
    endpoint: local ? url.origin : undefined,
    resource: resourceIdentity('sqs', url.origin, path[1], path[2]),
  }
}

function prepareRoute(input: { settings: unknown }) {
  const settings = routeSchema.parse(input.settings)
  const source = queueAddress(settings.source, settings.region)
  const deadLetter = queueAddress(settings.deadLetter, settings.region)
  const quarantine = queueAddress(settings.quarantine, settings.region)
  if (source.endpoint !== deadLetter.endpoint || source.endpoint !== quarantine.endpoint) {
    throw new QueueDriverError('invalid_route')
  }
  return {
    settings,
    sourceIdentity: source.resource,
    deadLetterIdentity: deadLetter.resource,
    exclusiveIdentities: [quarantine.resource],
    capabilities: {
      maxPayloadBytes,
      maxDelayMs: maxDelaySeconds * delayGranularityMs,
      delayGranularityMs,
      leaseRenewal: true,
      abandonment: false,
      deadLetter: 'guaranteed' as const,
      deadLetterRetentionMs: minDeadLetterRetentionSeconds * 1000,
      statusMetrics: metrics,
    },
  }
}

function sqsOperations(sdk: SqsSdk, client: SQSClient, settings: Settings, timeoutMs: number) {
  const remove = (queueUrl: string, receipt: string, signal: AbortSignal) =>
    client.send(new sdk.DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receipt }), {
      abortSignal: operationSignal(signal, timeoutMs),
    })
  const renew = (receipt: string, signal: AbortSignal) =>
    client.send(new sdk.ChangeMessageVisibilityCommand({
      QueueUrl: settings.source,
      ReceiptHandle: receipt,
      VisibilityTimeout: settings.visibilitySeconds,
    }), { abortSignal: operationSignal(signal, timeoutMs) })
  const send = async (queueUrl: string, encoded: string, delayMs: number, signal: AbortSignal) => {
    try {
      const result = await client.send(new sdk.SendMessageCommand({
        QueueUrl: queueUrl, MessageBody: encoded, DelaySeconds: Math.ceil(delayMs / delayGranularityMs),
      }), { abortSignal: operationSignal(signal, timeoutMs) })
      if (!result.MessageId) throw new QueueDriverError('publish_uncertain')
    } catch {
      throw new QueueDriverError('publish_uncertain')
    }
  }
  const attributes = async (queueUrl: string, signal: AbortSignal) => (
    await client.send(new sdk.GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['QueueArn', 'RedrivePolicy', 'MessageRetentionPeriod',
        'ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed'],
    }), { abortSignal: operationSignal(signal, timeoutMs) })
  ).Attributes ?? {}
  const receive = async (queueUrl: string, waitSeconds: number, signal: AbortSignal): Promise<Receipt | undefined> => {
    // The visibility window can start any time after the request begins.
    const pollSeconds = Math.min(waitSeconds, Math.floor(settings.visibilitySeconds / 3))
    const requestedAt = performance.now()
    const message = (await client.send(new sdk.ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: pollSeconds,
      VisibilityTimeout: settings.visibilitySeconds,
      MessageSystemAttributeNames: ['ApproximateReceiveCount'],
    }), { abortSignal: operationSignal(signal, timeoutMs + pollSeconds * 1_000) })).Messages?.[0]
    return message && { message, requestedAt }
  }
  return { remove, renew, send, attributes, receive }
}

export const queueDriver = defineQueueDriver<Settings>({
  edition: 'enterprise',
  contractVersion: 1,
  packageVersion: metadata.version,
  prepareRoute,
  async createDriver({ routes, signal, timeoutMs }) {
    requireEnterpriseQueue()
    const sdk = await import('@aws-sdk/client-sqs')
    const clients = new Map<string, SQSClient>()
    const consumers = new Set<ReturnType<typeof startPollingConsumer<Receipt>>>()

    function operations(settings: Settings) {
      const { endpoint } = queueAddress(settings.source, settings.region)
      const key = JSON.stringify([settings.region, endpoint])
      let client = clients.get(key)
      if (!client) {
        client = new sdk.SQSClient({ region: settings.region, endpoint, maxAttempts: 1 })
        clients.set(key, client)
      }
      return sqsOperations(sdk, client, settings, timeoutMs)
    }

    try {
      await Promise.all([...routes.values()].map(async ({ settings }) => {
        const broker = operations(settings)
        const [source, deadLetter, quarantine] = await Promise.all([
          broker.attributes(settings.source, signal),
          broker.attributes(settings.deadLetter, signal),
          broker.attributes(settings.quarantine, signal),
        ])
        const policy = z.object({
          deadLetterTargetArn: z.string(),
          maxReceiveCount: z.coerce.number().int().min(1).max(1000),
        }).parse(JSON.parse(source.RedrivePolicy ?? 'null'))
        const unique = new Set([source.QueueArn, deadLetter.QueueArn, quarantine.QueueArn])
        if (unique.has(undefined) || unique.size !== 3
          || policy.deadLetterTargetArn !== deadLetter.QueueArn
          || !(Number(source.MessageRetentionPeriod) > maxDelaySeconds)
          || !(Number(deadLetter.MessageRetentionPeriod) >= Number(source.MessageRetentionPeriod) + minDeadLetterRetentionSeconds)) {
          throw new QueueDriverError('invalid_route')
        }
      }))
    } catch {
      for (const client of clients.values()) client.destroy()
      throw new QueueDriverError('unavailable')
    }

    return {
      publish: ({ settings }, encoded, options) =>
        operations(settings).send(settings.source, encoded, options.delayMs, options.signal),
      async startConsumer({ settings }, options) {
        const broker = operations(settings)
        await broker.attributes(settings.source, options.signal)
        const consumer = startPollingConsumer(options, {
          receive: (signal) => broker.receive(settings.source, settings.waitSeconds, signal),
          idleDelayMs: 0,
          async process({ message, requestedAt }, signal) {
            if (!message.ReceiptHandle) return
            const receipt = message.ReceiptHandle
            const body = message.Body ?? ''
            const attempt = Number(message.Attributes?.ApproximateReceiveCount ?? 1)
            const visibilityMs = settings.visibilitySeconds * 1000
            const lease = createPollingLease(signal, requestedAt, visibilityMs)
            const delivery = await withRenewingLease(signal, Math.floor(visibilityMs / 3),
              async (signal) => { await broker.renew(receipt, signal) },
              async (isLeaseValid) => {
                if (!isLeaseValid()) return false
                const disposition = await options.deliver(body, attempt)
                if (disposition === 'retry' || !isLeaseValid()) return false
                if (disposition === 'quarantine') await broker.send(settings.quarantine, body || 'null', 0, lease.operation())
                return true
              },
              lease,
            )
            if (delivery.valid && delivery.result) await broker.remove(settings.source, receipt, lease.operation())
          },
        })
        consumers.add(consumer)
        return consumer
      },
      async status({ settings }, { signal }) {
        const attributes = await operations(settings).attributes(settings.source, signal)
        const waiting = attributes.ApproximateNumberOfMessages
        const active = attributes.ApproximateNumberOfMessagesNotVisible
        const delayed = attributes.ApproximateNumberOfMessagesDelayed
        return { waiting: waiting === undefined ? null : Number(waiting),
          active: active === undefined ? null : Number(active), delayed: delayed === undefined ? null : Number(delayed) }
      },
      async redrive({ settings }, { limit, signal, isRecoverable, observeDelivery }) {
        const broker = operations(settings)
        let moved = 0
        for (let count = 0; count < limit; count++) {
          signal.throwIfAborted()
          const delivery = await broker.receive(settings.deadLetter, 1, signal)
          if (!delivery?.message.ReceiptHandle) break
          const body = delivery.message.Body ?? ''
          const progress = observeDelivery?.(body)
          const recoverable = isRecoverable(body)
          const lease = createPollingLease(signal, delivery.requestedAt, settings.visibilitySeconds * 1000)
          const publishSignal = lease.operation()
          progress?.publishing(recoverable ? 'source' : 'quarantine')
          await broker.send(recoverable ? settings.source : settings.quarantine, body || 'null', 0, publishSignal)
          progress?.accepted()
          const removalSignal = lease.operation()
          progress?.requestRemoval()
          await broker.remove(settings.deadLetter, delivery.message.ReceiptHandle, removalSignal)
          progress?.removalRequestCompleted()
          if (recoverable) moved++
        }
        return moved
      },
      async close(options) {
        try {
          await Promise.all([...consumers].map((consumer) => consumer.close(options)))
        } finally {
          for (const client of clients.values()) client.destroy()
          clients.clear()
          consumers.clear()
        }
      },
    }
  },
})
