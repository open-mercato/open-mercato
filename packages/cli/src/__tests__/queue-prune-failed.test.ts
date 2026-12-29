import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { registerCliModules, run } from '../mercato'

describe('mercato queue prune-failed CLI command', () => {
  const originalStrategy = process.env.QUEUE_STRATEGY
  const originalRoutes = process.env.QUEUE_ROUTES
  const originalBaseDir = process.env.QUEUE_BASE_DIR
  const originalRetentionHours = process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
  let tmpDir: string
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-cli-prune-failed-'))
    process.env.QUEUE_STRATEGY = 'local'
    process.env.QUEUE_BASE_DIR = tmpDir
    delete process.env.QUEUE_ROUTES
    delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    registerCliModules([])
    logSpy = jest.spyOn(console, 'log').mockImplementation()
    errorSpy = jest.spyOn(console, 'error').mockImplementation()
  })

  afterEach(() => {
    logSpy.mockRestore()
    errorSpy.mockRestore()
    if (originalStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = originalStrategy
    if (originalRoutes === undefined) delete process.env.QUEUE_ROUTES
    else process.env.QUEUE_ROUTES = originalRoutes
    if (originalBaseDir === undefined) delete process.env.QUEUE_BASE_DIR
    else process.env.QUEUE_BASE_DIR = originalBaseDir
    if (originalRetentionHours === undefined) delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    else process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = originalRetentionHours
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function seedQuarantineFile(queueName: string, fileName: string, ageHours: number): string {
    const queueDir = path.join(tmpDir, queueName)
    fs.mkdirSync(queueDir, { recursive: true })
    const filePath = path.join(queueDir, fileName)
    fs.writeFileSync(filePath, '{"corrupted":true}', 'utf8')
    const timestamp = new Date(Date.now() - ageHours * 3_600_000)
    fs.utimesSync(filePath, timestamp, timestamp)
    return filePath
  }

  it('prints usage help and exits 0 on --help', async () => {
    const code = await run(['node', 'mercato', 'queue', 'prune-failed', '--help'])
    expect(code).toBe(0)
    const output = logSpy.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(output).toContain('mercato queue prune-failed [--queue <name> | --all] [--dry-run]')
  })

  it('rejects conflicting or malformed arguments', async () => {
    expect(await run(['node', 'mercato', 'queue', 'prune-failed', '--queue', 'events', '--all'])).toBe(1)
    expect(await run(['node', 'mercato', 'queue', 'prune-failed', '--queue'])).toBe(1)
    expect(await run(['node', 'mercato', 'queue', 'prune-failed', '--unknown'])).toBe(1)
  })

  it('supports --queue, --dry-run, and --all reaching retired local queues without starting handlers', async () => {
    const oldA = seedQuarantineFile('quiet-a', 'queue.corrupted.1000.old.json', 250)
    const youngA = seedQuarantineFile('quiet-a', 'queue.corrupted.1001.young.json', 12)
    const oldRetired = seedQuarantineFile('retired-b', 'queue.corrupted.2000.old.json', 300)

    const dryCode = await run(['node', 'mercato', 'queue', 'prune-failed', '--queue', 'quiet-a', '--dry-run'])
    expect(dryCode).toBe(0)
    expect(fs.existsSync(oldA)).toBe(true)
    expect(fs.existsSync(youngA)).toBe(true)

    const singleCode = await run(['node', 'mercato', 'queue', 'prune-failed', '--queue=quiet-a'])
    expect(singleCode).toBe(0)
    expect(fs.existsSync(oldA)).toBe(false)
    expect(fs.existsSync(youngA)).toBe(true)
    expect(fs.existsSync(oldRetired)).toBe(true)

    const allCode = await run(['node', 'mercato', 'queue', 'prune-failed', '--all'])
    expect(allCode).toBe(0)
    expect(fs.existsSync(oldRetired)).toBe(false)
  })

  it('reports disabled count-only mode and removes nothing when QUEUE_FAILED_JOB_RETENTION_HOURS=0', async () => {
    process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = '0'
    const oldFile = seedQuarantineFile('zero-queue', 'queue.corrupted.1000.old.json', 500)

    const code = await run(['node', 'mercato', 'queue', 'prune-failed', '--queue', 'zero-queue'])
    expect(code).toBe(0)
    expect(fs.existsSync(oldFile)).toBe(true)
    const output = logSpy.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(output).toContain('QUEUE_FAILED_JOB_RETENTION_HOURS=0')
  })

  it('keeps external npm queue provider behavior compatible (rejects explicit --queue, skips on --all)', async () => {
    process.env.QUEUE_STRATEGY = 'npm:@example/partner-queue'
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { events: { topic: 'events' } },
    })
    const oldBaseline = seedQuarantineFile('baseline-queue', 'queue.corrupted.1000.old.json', 250)

    const singleCode = await run(['node', 'mercato', 'queue', 'prune-failed', '--queue', 'events'])
    expect(singleCode).toBe(1)

    const allCode = await run(['node', 'mercato', 'queue', 'prune-failed', '--all'])
    expect(allCode).toBe(0)
    expect(fs.existsSync(oldBaseline)).toBe(false)
  })
})

const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

describeWithRedis('mercato queue prune-failed CLI command (real Redis)', () => {
  const originalStrategy = process.env.QUEUE_STRATEGY
  const originalRedisUrl = process.env.REDIS_URL
  const originalRetentionHours = process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    process.env.QUEUE_STRATEGY = 'async'
    process.env.REDIS_URL = redisUrl
    delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    registerCliModules([])
    logSpy = jest.spyOn(console, 'log').mockImplementation()
    errorSpy = jest.spyOn(console, 'error').mockImplementation()
  })

  afterEach(() => {
    logSpy.mockRestore()
    errorSpy.mockRestore()
    if (originalStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = originalStrategy
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL
    else process.env.REDIS_URL = originalRedisUrl
    if (originalRetentionHours === undefined) delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    else process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = originalRetentionHours
  })

  it('prunes an old failed BullMQ job via `mercato queue prune-failed --queue <name>` with no worker running', async () => {
    const [{ createQueue }, { default: IORedis }] = await Promise.all([
      import('@open-mercato/queue'),
      import('ioredis'),
    ])
    const queueName = `cli-prune-redis-${crypto.randomUUID().slice(0, 8)}`
    const redis = new IORedis(redisUrl as string, { maxRetriesPerRequest: null })
    const producer = createQueue<{ label: string }>(queueName, 'async', { attempts: 1 })
    const seeder = createQueue<{ label: string }>(queueName, 'async', { attempts: 1 })

    try {
      await seeder.process(async () => { throw new Error('cli fixture fail') })
      const oldId = await producer.enqueue({ label: 'old' }, { jobId: 'cli-old' })
      const youngId = await producer.enqueue({ label: 'young' }, { jobId: 'cli-young' })

      const deadline = Date.now() + 15_000
      while ((await producer.getJobCounts()).failed < 2) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for fixture jobs to fail')
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      await seeder.close()

      const oldTs = Date.now() - 250 * 3_600_000
      await redis.hset(`bull:${queueName}:${oldId}`, 'finishedOn', String(oldTs))
      await redis.zadd(`bull:${queueName}:failed`, String(oldTs), oldId)

      const dryExit = await run(['node', 'mercato', 'queue', 'prune-failed', '--queue', queueName, '--dry-run'])
      expect(dryExit).toBe(0)
      expect((await producer.getJobCounts()).failed).toBe(2)

      const pruneExit = await run(['node', 'mercato', 'queue', 'prune-failed', '--queue', queueName])
      expect(pruneExit).toBe(0)
      expect((await producer.getJobCounts()).failed).toBe(1)
      expect(await redis.exists(`bull:${queueName}:${oldId}`)).toBe(0)
      expect(await redis.exists(`bull:${queueName}:${youngId}`)).toBe(1)
    } finally {
      await seeder.close()
      await producer.clear()
      await producer.close()
      await redis.quit()
    }
  }, 60_000)
})
