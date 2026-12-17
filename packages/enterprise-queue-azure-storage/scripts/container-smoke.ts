import { randomBytes } from 'node:crypto'
import { QueueServiceClient } from '@azure/storage-queue'
import { GenericContainer, Wait } from 'testcontainers'
import { verifyPollingBroker } from '../../enterprise-queue-kit/test-support/polling-smoke'
import { queueDriver } from '../src/index'

const image = 'mcr.microsoft.com/azure-storage/azurite:3.35.0'
const account = 'devstoreaccount1'
const key = randomBytes(64).toString('base64')
const container = await new GenericContainer(image)
  .withCommand(['azurite-queue', '--queueHost', '0.0.0.0', '--skipApiVersionCheck'])
  .withEnvironment({ AZURITE_ACCOUNTS: `${account}:${key}` })
  .withExposedPorts(10001)
  .withWaitStrategy(Wait.forListeningPorts())
  .withStartupTimeout(90_000)
  .start()

const endpoint = `http://127.0.0.1:${container.getMappedPort(10001)}/${account}`
const connection = `DefaultEndpointsProtocol=http;AccountName=${account};AccountKey=${key};QueueEndpoint=${endpoint}`
process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
process.env.OM_QUEUE_AZURITE_CONNECTION_STRING = connection
const service = QueueServiceClient.fromConnectionString(connection)
const source = 'om-qa-source'
const deadLetter = 'om-qa-dead'
const quarantine = 'om-qa-quarantine'
const abortSignal = AbortSignal.timeout(90_000)
try {
  for (const name of [source, deadLetter, quarantine]) {
    await service.getQueueClient(name).create({ abortSignal })
  }
  const hasMessage = async (name: string) => Boolean(
    (await service.getQueueClient(name).peekMessages({ abortSignal })).peekedMessageItems.length,
  )
  await verifyPollingBroker(queueDriver, {
    settings: { endpoint, source, deadLetter, quarantine, visibilitySeconds: 5, maxAttempts: 2 },
    waitingForDeadLetter: () => hasMessage(deadLetter),
    waitingForQuarantine: () => hasMessage(quarantine),
    insertMalformed: async () => {
      await service.getQueueClient(source).sendMessage('malformed', { abortSignal })
    },
  })
} finally {
  await container.stop()
}
