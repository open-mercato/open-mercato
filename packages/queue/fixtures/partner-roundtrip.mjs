import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import {
  closeQueueProviders,
  getExternalQueueStatus,
  initializeQueueProviders,
  startExternalQueueWorker,
} from '@open-mercato/queue/driver-runtime'
import { createModuleQueue, createRoutedQueueProducer } from '@open-mercato/queue'
import { defineQueueProviderRegistration } from '@open-mercato/queue/driver'
import packageMetadata from '@queue-fixture/mercato-partner-driver/package.json' with { type: 'json' }

const [action, marker] = process.argv.slice(2)
const name = 'example-todos-bulk-complete'
const runner = new AbortController()
const provider = defineQueueProviderRegistration({
  packageMetadata,
  load: () => import('@queue-fixture/mercato-partner-driver').then(({ queueDriver }) => queueDriver),
})

try {
  await initializeQueueProviders([provider])
  if (action === 'produce') {
    const scopedJob = { fixtureId: marker, tenantId: 'queue-tenant', organizationId: 'queue-org' }
    const jobId = await createRoutedQueueProducer(name).enqueue(scopedJob, { jobId: `qa-${marker}` })
    assert.equal(jobId, `qa-${marker}`)
    const status = await getExternalQueueStatus(name)
    assert.deepEqual(status?.metrics, { waiting: 1 })
    const recovery = createModuleQueue('example-todos-bulk-dispatch')
    try {
      assert.equal(recovery.strategy, 'local')
      assert.equal((await recovery.getJobCounts()).waiting, 0)
    } finally {
      await recovery.close()
    }
  } else if (action === 'consume') {
    const job = Promise.withResolvers()
    const consumer = await startExternalQueueWorker(name, async (input, ctx) => {
      try {
        assert.deepEqual(input.payload, { fixtureId: marker, tenantId: 'queue-tenant', organizationId: 'queue-org' })
        assert.equal(input.id, `qa-${marker}`)
        assert.deepEqual(ctx, { jobId: input.id, queueName: name, attemptNumber: 1 })
        job.resolve()
      } catch (error) {
        job.reject(error)
      }
    }, { concurrency: 1 })
    assert(consumer)
    try {
      await Promise.race([
        job.promise,
        delay(10_000, undefined, { signal: runner.signal }).then(() => { throw new Error('[internal] Partner delivery timed out') }),
      ])
    } finally {
      await consumer.close({ signal: AbortSignal.timeout(10_000) })
    }
    assert.deepEqual((await getExternalQueueStatus(name))?.metrics, { waiting: 0 })
  } else {
    throw new Error('[internal] Invalid fixture action')
  }
} finally {
  runner.abort()
  await closeQueueProviders()
}
