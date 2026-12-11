import { GetQueueAttributesCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import { verifyPollingBroker } from '../../enterprise-queue-kit/test-support/polling-smoke'
import { queueDriver } from '../src/index'

const brokerErrorNames = new Set([
  'AccessDenied', 'AccessDeniedException', 'CredentialsProviderError', 'ExpiredToken',
  'InvalidAttributeName', 'InvalidSecurity', 'QueueDoesNotExist', 'RequestThrottled',
  'TimeoutError', 'AbortError',
])

let stage = 'checking protected runner approval (OM_QUEUE_LIVE_APPROVED must be 1)'
try {
  if (process.env.OM_QUEUE_LIVE_APPROVED !== '1') throw new Error(stage)
  stage = 'validating the dedicated HTTPS QA queue route'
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
    stage = 'checking that the disposable queues are empty'
    for (const queue of [settings.source, settings.deadLetter, settings.quarantine]) {
      const attributes = await queueAttributes(queue)
      if ([attributes.ApproximateNumberOfMessages, attributes.ApproximateNumberOfMessagesNotVisible,
        attributes.ApproximateNumberOfMessagesDelayed].some((count) => count !== '0')) {
        throw new Error('Live smoke requires empty disposable queues')
      }
    }
    stage = 'checking that the source redrives after two receives'
    const source = await queueAttributes(settings.source)
    if (Number(JSON.parse(source.RedrivePolicy ?? 'null')?.maxReceiveCount) !== 2) {
      throw new Error('The fixture source must redrive after two receives')
    }
    const hasVisibleMessage = async (queue: string) =>
      Number((await queueAttributes(queue)).ApproximateNumberOfMessages) > 0
    stage = 'verifying broker delivery and recovery'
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
  const reason = error instanceof Error && brokerErrorNames.has(error.name) ? ` (${error.name})` : ''
  process.stderr.write(`Hosted SQS smoke failed while ${stage}${reason}. Check fixture policy and runner access in the protected environment.\n`)
  process.exitCode = 1
}
