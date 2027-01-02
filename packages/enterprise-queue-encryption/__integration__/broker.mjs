// Run once per provider, exclusively against new loopback fixtures.
import { strict as assert } from 'node:assert'
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerQueueProtection } from '@open-mercato/queue-provider-kit/payload-encryption'
import { createProtection, withQueueRotation } from '../dist/index.js'

const [suffix, port] = process.argv.slice(2)
assert.match(port, /^[1-9][0-9]{2,4}$/)
assert.ok(['rabbitmq', 'sqs', 'azure-storage', 'gcp-pubsub', 'kafka'].includes(suffix))
const address = '127.0.0.1:' + port
const name = '@open-mercato/enterprise-queue-' + suffix
const source = 'qa' + randomUUID().replaceAll('-', '')
const deadLetter = source + 'dead'
const quarantine = source + 'quarantine'
async function provision() {
  if (suffix === 'rabbitmq') {
    process.env.OM_TEST_AMQP = 'amqp://guest:guest@' + address + '/%2F'
    return { source, deadLetter, broker: 'amqp://' + address + '/%2F', urlEnv: 'OM_TEST_AMQP' }
  }
  if (suffix === 'kafka') return {
    brokers: [address], expectedClusterId: 'MkU3OEVBNTcwNTJENDM2Qk', tls: false,
    topic: 'qa14397source', deadLetterTopic: 'qa14397dead', consumerGroup: source,
    sessionTimeoutMs: 6000, heartbeatIntervalMs: 1500, maxPollIntervalMs: 30000,
  }
  if (suffix === 'azure-storage') {
    const endpoint = 'http://' + address + '/devstoreaccount1'
    const key = process.env.OM_TEST_AZURITE_KEY
    assert.equal(Buffer.from(key, 'base64').length, 64)
    const connection = 'DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=' + key + ';QueueEndpoint=' + endpoint
    process.env.OM_QUEUE_AZURITE_CONNECTION_STRING = connection
    const { QueueServiceClient } = await import('@azure/storage-queue')
    const service = QueueServiceClient.fromConnectionString(connection)
    for (const queue of [source, deadLetter, quarantine]) await service.getQueueClient(queue).create()
    return { endpoint, source, deadLetter, quarantine, visibilitySeconds: 5, maxAttempts: 2 }
  }
  if (suffix === 'gcp-pubsub') {
    process.env.PUBSUB_EMULATOR_HOST = address
    const { PubSub } = await import('@google-cloud/pubsub')
    const projectId = 'om-qa-project'
    const client = new PubSub({ projectId })
    try {
      for (const id of [deadLetter, source]) {
        const [topic] = await client.createTopic(id)
        await topic.createSubscription(id + 'sub', id === source ? { deadLetterPolicy: {
          deadLetterTopic: client.topic(deadLetter).name, maxDeliveryAttempts: 5,
        } } : {})
      }
    } finally { await client.close() }
    return { projectId, topic: source, subscription: source + 'sub', deadLetterTopic: deadLetter, deadLetterSubscription: deadLetter + 'sub' }
  }
  const { SQSClient, CreateQueueCommand, GetQueueAttributesCommand } = await import('@aws-sdk/client-sqs')
  const region = 'us-east-1'
  const endpoint = 'http://' + address
  Object.assign(process.env, { AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_EC2_METADATA_DISABLED: 'true' })
  const client = new SQSClient({ region, endpoint })
  const create = async (QueueName, attributes = {}) => {
    const { QueueUrl } = await client.send(new CreateQueueCommand({ QueueName, Attributes: { MessageRetentionPeriod: '86400', ...attributes } }))
    return endpoint + '/' + new URL(QueueUrl).pathname.split('/').slice(-2).join('/')
  }
  try {
    const dlq = await create(deadLetter, { MessageRetentionPeriod: '172800' })
    const arn = (await client.send(new GetQueueAttributesCommand({ QueueUrl: dlq, AttributeNames: ['QueueArn'] }))).Attributes.QueueArn
    const work = await create(source, { VisibilityTimeout: '5', RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn, maxReceiveCount: 2 }) })
    return { region, source: work, deadLetter: dlq, quarantine: await create(quarantine), visibilitySeconds: 5, waitSeconds: 1 }
  } finally { client.destroy() }
}

const queue = 'example-todos-bulk-complete'
const settings = await provision()
const root = await mkdtemp(join(tmpdir(), 'om-broker-'))
Object.assign(process.env, { NODE_ENV: 'test', OM_ENABLE_ENTERPRISE_MODULES: 'true', TENANT_DATA_ENCRYPTION: 'true',
  QUEUE_STRATEGY: 'npm:' + name, QUEUE_BASE_DIR: root, QUEUE_ROUTES: JSON.stringify({ baseline: 'local', queues: { [queue]: settings } }) })
const tenantId = randomUUID()
const data = { tenantId, secret: randomUUID() }
const dek = { tenantId, key: randomBytes(32).toString('base64') }
registerQueueProtection(createProtection(async () => ({ requireWriteDek: () => dek, getCurrentReadDek: () => dek, getReadDeks: () => [] })))
const host = await import('@open-mercato/queue/driver-runtime')
const { queueDriver } = await import(name)
const packageMetadata = createRequire(import.meta.url)(name + '/package.json')
let consumer
let published = false
try {
  await host.initializeQueueProviders([{ packageMetadata, load: async () => ({
    ...queueDriver,
    async createDriver(context) {
      const driver = await queueDriver.createDriver(context)
      return new Proxy(driver, { get(target, property) {
        if (property === 'publish') return (route, encoded, options) => {
          assert.ok(!encoded.includes(data.secret))
          published = true
          return driver.publish(route, encoded, options)
        }
        return Reflect.get(target, property)
      } })
    },
  }) }])
  const result = Promise.withResolvers()
  const producer = host.createExternalQueueProducer(queue)
  consumer = await host.startExternalQueueWorker(queue, async job => { result.resolve(job.payload) }, { concurrency: 1 })
  await producer.enqueue(data)
  assert.ok(published)
  assert.deepEqual(await result.promise, data)
  let rotated = false
  const queueHold = { id: randomUUID(), windowId: randomUUID(), drainReport: { drained: true }, async assertLive() {} }
  await assert.rejects(withQueueRotation({ tenantId, organizationId: null, dryRun: false, queueHold, discardQueueStdin: true },
    async () => { rotated = true }), /QUEUE_COVERAGE_UNKNOWN/)
  assert.equal(rotated, false)
  console.log(suffix, 'PASS opaque publish, typed delivery, unverifiable inventory refused, no rotation')
} finally {
  await consumer?.close({ signal: AbortSignal.timeout(5000) })
  await host.closeQueueProviders()
  await rm(root, { recursive: true, force: true })
}
