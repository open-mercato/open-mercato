import {
  CreateQueueCommand, GetQueueAttributesCommand, SendMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs'
import { GenericContainer, Wait } from 'testcontainers'
import { verifyPollingBroker } from '../../enterprise-queue-kit/test-support/polling-smoke'
import { queueDriver } from '../src/index'

const image = 'localstack/localstack:4.8.1'
const container = await new GenericContainer(image)
  .withEnvironment({ SERVICES: 'sqs', SQS_ENDPOINT_STRATEGY: 'path' })
  .withExposedPorts(4566)
  .withWaitStrategy(Wait.forHttp('/_localstack/health', 4566))
  .withStartupTimeout(90_000)
  .start()

const endpoint = `http://127.0.0.1:${container.getMappedPort(4566)}`
process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
process.env.AWS_ACCESS_KEY_ID = 'test'
process.env.AWS_SECRET_ACCESS_KEY = 'test'
process.env.AWS_EC2_METADATA_DISABLED = 'true'
const region = 'us-east-1'
const client = new SQSClient({ endpoint, region })
const abortSignal = AbortSignal.timeout(90_000)
try {
  async function create(name: string, attributes: Record<string, string> = {}): Promise<string> {
    const { QueueUrl } = await client.send(new CreateQueueCommand({
      QueueName: name, Attributes: { MessageRetentionPeriod: '86400', ...attributes },
    }), { abortSignal })
    if (!QueueUrl) throw new Error('Queue creation returned no URL')
    const parts = new URL(QueueUrl).pathname.split('/').filter(Boolean)
    const [account, queue] = parts.slice(-2)
    return `${endpoint}/${account}/${queue}`
  }
  const deadLetter = await create('om-qa-dead', { MessageRetentionPeriod: '172800' })
  const quarantine = await create('om-qa-quarantine')
  const deadLetterArn = (await client.send(new GetQueueAttributesCommand({
    QueueUrl: deadLetter, AttributeNames: ['QueueArn'],
  }), { abortSignal })).Attributes?.QueueArn
  if (!deadLetterArn) throw new Error('The broker returned no dead letter queue ARN')
  const source = await create('om-qa-source', {
    VisibilityTimeout: '5',
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: deadLetterArn, maxReceiveCount: 2 }),
  })
  const hasMessage = async (QueueUrl: string) => {
    const result = await client.send(new GetQueueAttributesCommand({
      QueueUrl, AttributeNames: ['ApproximateNumberOfMessages'],
    }), { abortSignal })
    return Number(result.Attributes?.ApproximateNumberOfMessages) > 0
  }
  await verifyPollingBroker(queueDriver, {
    settings: { source, deadLetter, quarantine, region, visibilitySeconds: 5, waitSeconds: 1 },
    waitingForDeadLetter: () => hasMessage(deadLetter),
    waitingForQuarantine: () => hasMessage(quarantine),
    insertMalformed: async () => {
      await client.send(new SendMessageCommand({ QueueUrl: source, MessageBody: 'malformed' }), { abortSignal })
    },
  })
} finally {
  client.destroy()
  await container.stop()
}
