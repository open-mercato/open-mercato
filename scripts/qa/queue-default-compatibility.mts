import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { GenericContainer, Wait } from 'testcontainers'
import type { QueueStrategyType } from '@open-mercato/queue'

const execFile = promisify(execFileCallback)
const root = path.resolve(import.meta.dirname, '../..')
const opts = process.argv.slice(2)

async function queueOperation(
  index: string,
  action: string,
  strategy: string,
  queueName: string,
  value: string,
) {
  assert.ok(strategy === 'local' || strategy === 'async')
  const queues = await import(index) as typeof import('@open-mercato/queue')
  const queue = queues.createModuleQueue<{ value: string }>(queueName)
  assert.equal(queue.strategy, strategy)
  try {
    if (action === 'write') {
      await queue.enqueue({ value })
      return
    }
    assert.equal(action, 'read')
    const pending = await queues.getQueuePendingProbe(queueName, strategy)
    assert.equal(pending.error, false)
    assert.equal(pending.ready, 1)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const read = Promise.withResolvers<string>()
      timer = setTimeout(() => read.reject(new Error('Retained job was not delivered')), 15_000)
      await Promise.all([
        queue.process(async ({ payload }) => { read.resolve(payload.value) }),
        read.promise.then((payload) => assert.equal(payload, value)),
      ])
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await queue.close()
  }
}

if (opts[0] === '--child') {
  const [, index, action, strategy, queueName, value] = opts
  await queueOperation(index, action, strategy, queueName, value)
} else {
  assert.equal(opts[0], '--baseline', 'Usage: yarn tsx scripts/qa/queue-default-compatibility.mts --baseline <pre-extraction ref>')
  assert.match(opts[1] ?? '', /^[a-zA-Z0-9][a-zA-Z0-9/._-]*$/)
  const { stdout } = await execFile('git', ['rev-parse', '--verify', opts[1] + '^{commit}'], { cwd: root })
  const baseline = stdout.trim()
  const scratch = await mkdtemp(path.join(tmpdir(), 'om-queue-compat-'))
  let redis: Awaited<ReturnType<GenericContainer['start']>> | undefined
  try {
    const archive = path.join(scratch, 'baseline.tar')
    await execFile('git', ['archive', '--format=tar', '--output', archive, baseline, 'packages/queue/src'], { cwd: root })
    await execFile('tar', ['-xf', archive, '-C', scratch])
    await symlink(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'), 'dir')
    await writeFile(path.join(scratch, 'package.json'), JSON.stringify({ type: 'module' }))
    const existing = pathToFileURL(path.join(scratch, 'packages/queue/src/index.ts')).href
    const candidate = '@open-mercato/queue'
    redis = await new GenericContainer('redis:7.4.2-alpine')
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
      .start()
    for (const strategy of ['local', 'async'] satisfies QueueStrategyType[]) {
      for (const [producer, consumer, direction] of [
        [existing, candidate, 'upgrade'],
        [candidate, existing, 'rollback'],
      ]) {
        const queueName = `default-compat-${randomUUID()}`
        const env = {
          ...process.env,
          QUEUE_STRATEGY: strategy,
          QUEUE_ROUTES: '',
          QUEUE_BASE_DIR: path.join(scratch, 'retained'),
          QUEUE_REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}/0`,
        }
        const invoke = (implementation: string, action: 'write' | 'read') =>
          execFile(process.execPath, [
            '--import', 'tsx', import.meta.filename, '--child', implementation, action, strategy, queueName, direction,
          ], { cwd: root, env, timeout: 25_000 })
        await invoke(producer, 'write')
        await invoke(consumer, 'read')
        process.stdout.write(`PASS ${strategy} ${direction}, baseline ${baseline.slice(0, 12)}\n`)
      }
    }
  } finally {
    await redis?.stop()
    await rm(scratch, { recursive: true, force: true })
  }
}
