import { verifyQueueDriverConformance } from '@open-mercato/queue/testing'
import { QueueDriverError } from '@open-mercato/queue/driver'
import { queueDriver } from '../index'

const validateLive = process.env.OM_QUEUE_PUBSUB_LIVE_TESTS === '1' ? it : it.skip

validateLive('publishes and settles a synthetic message using the authorized Pub/Sub sandbox', async () => {
  if (process.env.PUBSUB_EMULATOR_HOST || !process.env.OM_QUEUE_PUBSUB_LIVE_SETTINGS) {
    throw new QueueDriverError('invalid_configuration')
  }
  try {
    const settings: unknown = JSON.parse(process.env.OM_QUEUE_PUBSUB_LIVE_SETTINGS)
    await verifyQueueDriverConformance({ definition: queueDriver, queueName: 'mercato-queue-live-check', settings, timeoutMs: 30_000 })
  } catch {
    throw new QueueDriverError('unavailable')
  }
}, 120_000)
