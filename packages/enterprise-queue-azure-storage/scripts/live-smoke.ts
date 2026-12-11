import assert from 'node:assert/strict'
import { DefaultAzureCredential } from '@azure/identity'
import { QueueServiceClient } from '@azure/storage-queue'
import { verifyPollingBroker } from '../../enterprise-queue-kit/test-support/polling-smoke'
import { queueDriver } from '../src/index'

assert.equal(process.env.OM_QUEUE_LIVE_APPROVED, '1', 'Use an approved protected runner and disposable queues')
try {
  const route = queueDriver.prepareRoute({
    queueName: 'qa',
    settings: JSON.parse(process.env.OM_QUEUE_AZURE_LIVE_ROUTE ?? 'null'),
  })
  const { settings } = route
  const names = [settings.source, settings.deadLetter, settings.quarantine]
  if (!settings.endpoint.startsWith('https://') || names.some((name) => !name.startsWith('om-queue-qa-'))) {
    throw new Error('Live smoke requires HTTPS and dedicated QA queues')
  }
  const service = new QueueServiceClient(settings.endpoint, new DefaultAzureCredential())
  const abortSignal = AbortSignal.timeout(85_000)
  for (const name of names) {
    const properties = await service.getQueueClient(name).getProperties({ abortSignal })
    if (properties.approximateMessagesCount !== 0) throw new Error('Live smoke requires empty disposable queues')
  }
  const hasMessage = async (name: string) => Boolean(
    (await service.getQueueClient(name).peekMessages({ abortSignal })).peekedMessageItems.length,
  )
  await verifyPollingBroker(queueDriver, {
    settings: { ...settings, visibilitySeconds: 5, maxAttempts: 2 },
    waitingForDeadLetter: () => hasMessage(settings.deadLetter),
    waitingForQuarantine: () => hasMessage(settings.quarantine),
    insertMalformed: async () => {
      await service.getQueueClient(settings.source).sendMessage('malformed', { abortSignal })
    },
  })
} catch {
  process.stderr.write('Hosted Azure Queue smoke failed. Check fixture resources and runner identity in the protected environment.\n')
  process.exitCode = 1
}
