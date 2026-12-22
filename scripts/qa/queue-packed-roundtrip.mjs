import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'
import { createModuleQueue, resolveQueueStrategy } from '@open-mercato/queue'
import { queueDriver as localDriver } from '@open-mercato/queue-provider-local'
import { queueDriver as bullmqDriver } from '@open-mercato/queue-provider-bullmq'

const requireFromApp = createRequire(import.meta.url)
const [operation, name, payload] = process.argv.slice(2)
const strategy = resolveQueueStrategy()

for (const [packageName, driver] of [
  ['@open-mercato/queue-provider-local', localDriver],
  ['@open-mercato/queue-provider-bullmq', bullmqDriver],
]) {
  const manifest = requireFromApp(`${packageName}/package.json`)
  assert.equal(driver.packageVersion, manifest.version)
  assert.equal(driver.edition, 'oss')
  assert.equal(driver.contractVersion, 1)
}

for (const packageName of [
  '@open-mercato/enterprise-queue-rabbitmq',
  '@open-mercato/enterprise-queue-sqs',
  '@open-mercato/enterprise-queue-azure-storage',
  '@open-mercato/enterprise-queue-gcp-pubsub',
]) {
  assert.throws(() => requireFromApp.resolve(packageName), { code: 'MODULE_NOT_FOUND' })
}

const queue = createModuleQueue(name, { concurrency: 1 })
assert.equal(queue.strategy, strategy)

try {
  if (operation === 'produce') {
    const jobId = await queue.enqueue({ payload }, { jobId: name })
    assert.equal(jobId, name)
    assert.equal((await queue.getJobCounts()).waiting, 1)
  } else if (operation === 'consume') {
    const delivered = Promise.withResolvers()
    const deadline = new AbortController()
    let count = 0
    try {
      await queue.process((job, context) => {
        count += 1
        assert.equal(job.payload.payload, payload)
        assert.equal(context.jobId, name)
        assert.equal(context.attemptNumber, 1)
        delivered.resolve()
        return Promise.resolve()
      })
      await Promise.race([
        delivered.promise,
        wait(15_000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error('[internal] Packed queue did not deliver its job')
        }),
      ])

      const end = Date.now() + 10_000
      while (Date.now() < end) {
        const counts = await queue.getJobCounts()
        if (counts.active + counts.waiting === 0) {
          assert.equal(counts.failed, 0)
          break
        }
        await wait(50)
      }
      const counts = await queue.getJobCounts()
      assert.equal(counts.active + counts.waiting + counts.failed, 0)
      assert.equal(count, 1)
    } finally {
      deadline.abort()
      await queue.clear()
    }
  } else {
    throw new Error('[internal] Expected produce or consume')
  }
} finally {
  await queue.close()
}
