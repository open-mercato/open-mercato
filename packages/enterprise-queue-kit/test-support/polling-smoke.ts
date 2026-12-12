import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import type { QueueDriverDefinition } from '@open-mercato/queue/driver'

async function until<T>(check: () => Promise<T | undefined>, timeoutMs = 45_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const result = await check()
    if (result !== undefined) return result
    await sleep(250)
  }
  throw new Error('Timed out waiting for the broker acceptance condition')
}

export async function verifyPollingBroker<Settings>(definition: QueueDriverDefinition<Settings>, options: {
  settings: unknown
  waitingForDeadLetter(): Promise<boolean>
  waitingForQuarantine(): Promise<boolean>
  insertMalformed(): Promise<void>
}): Promise<void> {
  const route = definition.prepareRoute({ queueName: 'qa', settings: options.settings })
  const signal = AbortSignal.timeout(150_000)
  const driver = await definition.createDriver({ routes: new Map([['qa', route]]), signal, timeoutMs: 10_000 })
  const delivered = new Map<string, { attempts: number[]; firstAt: number }>()
  let allowRedriven = false
  try {
    assert.ok(driver.status)
    assert.ok(driver.redrive)
    assert.ok(await driver.status(route, { signal }))
    const consumer = await driver.startConsumer(route, {
      concurrency: 2,
      signal,
      async deliver(body, attempt) {
        const record = delivered.get(body) ?? { attempts: [], firstAt: Date.now() }
        record.attempts.push(attempt)
        delivered.set(body, record)
        if (body === 'slow') await sleep(7_000)
        if (body === 'poison' && !allowRedriven) return 'retry'
        if (body !== 'slow' && body !== 'poison' && body !== 'delayed') return 'quarantine'
        return 'ack'
      },
    })
    try {
      const scheduledAt = Date.now()
      await driver.publish(route, 'delayed', { delayMs: 1_100, signal })
      await driver.publish(route, 'slow', { delayMs: 0, signal })
      await driver.publish(route, 'poison', { delayMs: 0, signal })
      await options.insertMalformed()
      const delayed = await until(async () => delivered.get('delayed'))
      assert.ok(delayed.firstAt - scheduledAt >= 1_100, 'delivery must not occur before the requested delay')
      await until(async () => await options.waitingForQuarantine() ? true : undefined)
      await until(async () => await options.waitingForDeadLetter() ? true : undefined)
      assert.ok((delivered.get('poison')?.attempts.length ?? 0) >= 2, 'poison reached the native retry threshold')
      allowRedriven = true
      assert.equal(await driver.redrive(route, { limit: 1, signal, isRecoverable: (body) => body === 'poison' }), 1)
      await until(async () => delivered.get('poison')?.attempts.at(-1) === 1 ? true : undefined)
      assert.deepEqual(delivered.get('slow')?.attempts, [1], 'lease renewal kept the slow delivery from being redelivered')
    } finally {
      await consumer.close({ signal: AbortSignal.timeout(15_000) })
    }
  } finally {
    await driver.close({ signal: AbortSignal.timeout(15_000) })
  }
  process.stdout.write('PASS: delayed delivery, lease renewal, acknowledgement, poison movement, quarantine, redrive, shutdown\n')
}
