import assert from 'node:assert/strict'
import { GetQueueAttributesCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { verifyPollingBroker } from '../../enterprise-queue-kit/test-support/polling-smoke'
import { queueDriver } from '../src/index'

function redactedReason(error: unknown): string {
  const reasons: string[] = []
  const seen = new Set<unknown>()
  let current = error
  while (current instanceof Error && !seen.has(current) && reasons.length < 5) {
    seen.add(current)
    const code = (current as Error & { code?: unknown }).code
    const label = typeof code === 'string' && code !== current.name ? `${current.name} (${code})` : current.name
    const message = current.message
      .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
      .replace(/arn:[^\s"',]+/gi, '<arn>')
      .replace(/\b\d{12}\b/g, '<account>')
      .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '<access-key>')
      .slice(0, 300)
    reasons.push(`${label}: ${message}`)
    current = current.cause
  }
  return reasons.length > 0 ? reasons.join(' <- caused by ') : 'non-error value thrown'
}

assert.equal(process.env.OM_QUEUE_LIVE_APPROVED, '1', 'Use an approved protected runner and disposable queues')
try {
  const route = queueDriver.prepareRoute({
    queueName: 'qa',
    settings: JSON.parse(process.env.OM_QUEUE_SQS_LIVE_ROUTE ?? 'null'),
  })
  const { settings } = route
  const urls = [settings.source, settings.deadLetter, settings.quarantine].map((value) => new URL(value))
  if (urls.some((url) => url.protocol !== 'https:' || !url.pathname.split('/').at(-1)?.startsWith('om-queue-qa-'))) {
    throw new Error('Live smoke requires HTTPS and dedicated QA queues')
  }
  const client = new SQSClient({ region: settings.region })
  const abortSignal = AbortSignal.timeout(85_000)
  try {
    async function queueAttributes(QueueUrl: string) {
      return (await client.send(new GetQueueAttributesCommand({
        QueueUrl,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible',
          'ApproximateNumberOfMessagesDelayed', 'RedrivePolicy'],
      }), { abortSignal })).Attributes ?? {}
    }
    for (const queue of [settings.source, settings.deadLetter, settings.quarantine]) {
      const attributes = await queueAttributes(queue)
      if ([attributes.ApproximateNumberOfMessages, attributes.ApproximateNumberOfMessagesNotVisible,
        attributes.ApproximateNumberOfMessagesDelayed].some((count) => count !== '0')) {
        throw new Error('Live smoke requires empty disposable queues')
      }
    }
    const source = await queueAttributes(settings.source)
    if (Number(JSON.parse(source.RedrivePolicy ?? 'null')?.maxReceiveCount) !== 2) {
      throw new Error('The fixture source must redrive after two receives')
    }
    const hasVisibleMessage = async (queue: string) =>
      Number((await queueAttributes(queue)).ApproximateNumberOfMessages) > 0
    await verifyPollingBroker(queueDriver, {
      settings: { ...settings, visibilitySeconds: 5, waitSeconds: 1 },
      waitingForDeadLetter: () => hasVisibleMessage(settings.deadLetter),
      waitingForQuarantine: () => hasVisibleMessage(settings.quarantine),
      insertMalformed: async () => {
        await client.send(new SendMessageCommand({ QueueUrl: settings.source, MessageBody: 'malformed' }), { abortSignal })
      },
    })
  } finally {
    client.destroy()
  }
} catch (error) {
  process.stderr.write('Hosted SQS smoke failed. Check fixture policy and runner access in the protected environment.\n')
  process.stderr.write(`Reason: ${redactedReason(error)}\n`)
  process.exitCode = 1
}
