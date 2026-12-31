import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Queue as BullQueue, QueueEvents } from 'bullmq'
import { parseRedisUrl } from '@open-mercato/shared/lib/redis/connection'
import { createQueue } from '../factory'

const event = {
  event: 'contacts.created',
  payload: { email: 'person@example.test' },
  options: { tenantId: 'tenant-1' },
}
const webhook = {
  providerKey: 'example',
  raw: { sender: 'sender@example.test', text: 'Private message' },
  scope: { tenantId: 'tenant-1', organizationId: null },
}
const routingScope = { tenantId: 'tenant-1', organizationId: null, jobType: 'import' }
const legacy = { source: 'legacy' }
const redisUrl = process.env.QUEUE_TEST_REDIS_URL

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    QUEUE_PAYLOAD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    QUEUE_PAYLOAD_ENCRYPTION_MODE: 'read-only',
  })
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('Local queue payload encryption', () => {
  let baseDir: string
  const queueName = 'encrypted'
  const queueFile = () => path.join(baseDir, queueName, 'queue.json')
  const openQueue = () => createQueue(queueName, 'local', { baseDir })

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(os.tmpdir(), 'queue-payload-'))
  })

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  it('seals event and webhook content, allows scoped removal, and reads mixed records', async () => {
    const reader = openQueue()
    process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE = 'write'
    const writer = openQueue()
    const invalidOrganization = { ...routingScope, organizationId: { detail: 'invalid org value' } }
    try {
      const legacyId = await reader.enqueue(legacy)
      await writer.enqueue(event)
      await writer.enqueue(webhook)
      const scopedId = await writer.enqueue({ ...routingScope, detail: 'scoped data' })
      await writer.enqueue(invalidOrganization)

      const file = await readFile(queueFile(), 'utf8')
      expect(file).not.toContain('person@example.test')
      expect(file).not.toContain('sender@example.test')
      expect(file).not.toContain('Private message')
      expect(file).not.toContain('scoped data')
      expect(file).not.toContain('invalid org value')
      expect(JSON.parse(file)).toEqual([
        expect.objectContaining({ payload: legacy }),
        expect.objectContaining({ payload: {}, sealedPayload: expect.any(String) }),
        expect.objectContaining({ payload: {}, sealedPayload: expect.any(String) }),
        expect.objectContaining({ payload: routingScope, sealedPayload: expect.any(String) }),
        expect.objectContaining({
          payload: { ...routingScope, organizationId: false },
          sealedPayload: expect.any(String),
        }),
      ])

      await expect(reader.getRecentJobs?.({ id: legacyId, limit: 1 })).resolves.toEqual([
        expect.objectContaining({ id: legacyId, data: legacy }),
      ])
      await expect(reader.getRecentJobs?.({ id: scopedId, limit: 1 })).resolves.toEqual([
        expect.objectContaining({ id: scopedId, type: 'import', data: undefined }),
      ])

      await expect(reader.removeQueuedJobsByScope({
        tenantId: 'tenant-1',
        organizationId: 'another-org',
        jobTypes: ['import'],
      })).resolves.toEqual({ removed: 0 })
      await expect(reader.removeQueuedJobsByScope({
        tenantId: 'tenant-1',
        organizationId: null,
        jobTypes: ['import'],
      })).resolves.toEqual({ removed: 1 })

      const handled: unknown[] = []
      await reader.process((job) => { handled.push(job.payload) }, { limit: 10 })
      expect(handled).toEqual([legacy, event, webhook, invalidOrganization])
    } finally {
      await reader.close()
      await writer.close()
    }
  })

  it('preserves ciphertext when a parked follow-up is promoted', async () => {
    const reader = openQueue()
    process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE = 'write'
    const writer = openQueue()
    const coalesce = { coalesce: { key: 'record-1' } }
    try {
      const jobId = await writer.enqueue(event, coalesce)
      const handled: unknown[] = []
      let parkedFile = ''
      let parkedId = ''
      await reader.process(async (job) => {
        handled.push(job.payload)
        parkedId = await writer.enqueue(webhook, coalesce)
        parkedFile = await readFile(queueFile(), 'utf8')
      }, { limit: 1 })

      expect(parkedId).toBe(jobId)
      expect(parkedFile).not.toContain('Private message')
      expect(JSON.parse(parkedFile)).toEqual([
        expect.objectContaining({ coalesceNext: expect.objectContaining({ sealedPayload: expect.any(String) }) }),
      ])
      const promotedFile = await readFile(queueFile(), 'utf8')
      expect(promotedFile).not.toContain('Private message')
      expect(JSON.parse(promotedFile)).toEqual([
        expect.objectContaining({ sealedPayload: expect.any(String) }),
      ])
      await reader.process((job) => { handled.push(job.payload) }, { limit: 1 })
      expect(handled).toEqual([event, webhook])
    } finally {
      await reader.close()
      await writer.close()
    }
  })

  it('rejects write mode without a valid key', () => {
    process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE = 'write'
    delete process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY
    expect(openQueue).toThrow('QUEUE_PAYLOAD_ENCRYPTION_KEY is required')
    process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY = 'invalid'
    expect(openQueue).toThrow('base64-encoded 32-byte key')
  })

  it('preserves a sealed job on its last handler attempt when the wrong key is configured', async () => {
    const correctKey = process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY
    process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE = 'write'
    const writer = openQueue()
    process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE = 'read-only'
    process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY = randomBytes(32).toString('base64')
    const reader = openQueue()
    try {
      const coalesce = { coalesce: { key: 'record-1' } }
      const jobId = await writer.enqueue(webhook, coalesce)
      const handler = jest.fn()
      await expect(reader.process(handler, { limit: 1 })).resolves.toMatchObject({ processed: 0, failed: 1 })
      const initialDeferredFile = await readFile(queueFile(), 'utf8')
      await expect(writer.enqueue(webhook, coalesce)).resolves.toBe(jobId)
      expect(await readFile(queueFile(), 'utf8')).toBe(initialDeferredFile)

      const [job] = JSON.parse(await readFile(queueFile(), 'utf8')) as Record<string, unknown>[]
      await writeFile(queueFile(), JSON.stringify([{ ...job, availableAt: new Date(0).toISOString(), attemptCount: 2 }]))
      await expect(reader.process(handler, { limit: 1 })).resolves.toMatchObject({ processed: 0, failed: 1 })
      expect(handler).not.toHaveBeenCalled()
      const file = await readFile(queueFile(), 'utf8')
      expect(file).not.toContain('Private message')
      expect(JSON.parse(file)).toEqual([
        expect.objectContaining({ id: jobId, attemptCount: 2, sealedPayload: job.sealedPayload }),
      ])
      const [deferred] = JSON.parse(file) as Record<string, unknown>[]
      await writeFile(queueFile(), JSON.stringify([{ ...deferred, availableAt: new Date(0).toISOString() }]))
      process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY = correctKey
      const recoveredReader = openQueue()
      try {
        await expect(recoveredReader.process(handler, { limit: 1 })).resolves.toMatchObject({ processed: 1, failed: 0 })
        expect(handler).toHaveBeenCalledWith(
          expect.objectContaining({ id: jobId, payload: webhook }),
          expect.objectContaining({ attemptNumber: 3 }),
        )
      } finally {
        await recoveredReader.close()
      }
    } finally {
      await reader.close()
      await writer.close()
    }
  })

  it('defaults to write mode whenever QUEUE_PAYLOAD_ENCRYPTION_KEY or QUEUE_PAYLOAD_ENCRYPTION_KEY_FILE is set without an explicit mode', async () => {
    const keyFile = path.join(baseDir, 'queue-key.txt')
    const key = randomBytes(32).toString('base64')
    await writeFile(keyFile, `${key}\n`, { mode: 0o600 })
    delete process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY
    delete process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE
    process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY_FILE = keyFile

    const queue = openQueue()
    try {
      await queue.enqueue(event)
      const raw = await readFile(queueFile(), 'utf8')
      expect(raw).toContain('"sealedPayload"')
      expect(raw).not.toContain('person@example.test')
    } finally {
      await queue.close()
    }
  })
})

const testWithRedis = redisUrl ? it : it.skip

testWithRedis('Redis stores sealed event and webhook data through failure while workers read both formats', async () => {
  if (!redisUrl) throw new Error('[internal] QUEUE_TEST_REDIS_URL is required')
  const name = `queue-payload-${randomUUID()}`
  const connection = parseRedisUrl(redisUrl)
  const rawQueue = new BullQueue(name, { connection })
  const events = new QueueEvents(name, { connection })
  const options = { connection: { url: redisUrl }, attempts: 1 }
  const reader = createQueue(name, 'async', options)
  process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE = 'write'
  const writer = createQueue(name, 'async', options)
  try {
    const rawRedis = await rawQueue.getBackend().client
    const legacyId = await reader.enqueue(legacy)
    const eventId = await writer.enqueue(event)
    const webhookId = await writer.enqueue(webhook)
    const scopedId = await writer.enqueue({ ...routingScope, detail: 'scoped data' })
    const conflictingScope = {
      ...routingScope,
      organizationId: 'organization-2',
      scope: { tenantId: 'another-tenant', organizationId: null },
    }
    const retainedId = await writer.enqueue(conflictingScope)
    const rawData = (id: string) => rawRedis.hget(rawQueue.toKey(id), 'data')

    await expect(rawData(legacyId)).resolves.toContain('"source":"legacy"')
    const storedEvent = await rawData(eventId)
    const storedWebhook = await rawData(webhookId)
    expect(storedEvent).toContain('"sealedPayload"')
    expect(storedEvent).not.toContain('person@example.test')
    expect(storedWebhook).toContain('"sealedPayload"')
    expect(storedWebhook).not.toContain('sender@example.test')
    expect(storedWebhook).not.toContain('Private message')
    await expect(rawData(scopedId)).resolves.toContain('"jobType":"import"')
    await expect(reader.getRecentJobs?.({ id: legacyId, limit: 1 })).resolves.toEqual([
      expect.objectContaining({ id: legacyId, data: legacy }),
    ])
    await expect(reader.getRecentJobs?.({ id: retainedId, limit: 1 })).resolves.toEqual([
      expect.objectContaining({ id: retainedId, type: 'import', data: undefined }),
    ])
    await expect(reader.removeQueuedJobsByScope({
      tenantId: 'tenant-1',
      organizationId: null,
      jobTypes: ['import'],
    })).resolves.toEqual({ removed: 1 })
    await expect(rawData(scopedId)).resolves.toBeNull()

    const handled: unknown[] = []
    const failedJob = await rawQueue.getJob(webhookId)
    const retainedJob = await rawQueue.getJob(retainedId)
    if (!failedJob || !retainedJob) throw new Error('[internal] Validation jobs were not queued')
    await events.waitUntilReady()
    await Promise.all([
      expect(failedJob.waitUntilFinished(events, 10_000)).rejects.toThrow('Expected job failure'),
      retainedJob.waitUntilFinished(events, 10_000),
      reader.process((job, context) => {
        handled.push(job.payload)
        if (context.jobId === webhookId) throw new Error('[internal] Expected job failure')
      }),
    ])
    expect(handled).toEqual([legacy, event, webhook, conflictingScope])
    await expect(rawData(webhookId)).resolves.toBe(storedWebhook)
    await reader.close()
    const completedData = await rawData(retainedId)
    if (!completedData) throw new Error('[internal] Completed fixture was not retained')
    const completed = JSON.parse(completedData) as Record<string, unknown>
    expect(completed.payload).toEqual({ jobType: 'import' })
    expect(completed).not.toHaveProperty('sealedPayload')
  } finally {
    await reader.close()
    await events.close()
    await rawQueue.obliterate({ force: true })
    await rawQueue.close()
    await writer.close()
  }
}, 20_000)

testWithRedis('Redis defers an unreadable job without spending its handler attempt', async () => {
  if (!redisUrl) throw new Error('[internal] QUEUE_TEST_REDIS_URL is required')
  const name = `queue-payload-retry-${randomUUID()}`
  const connection = parseRedisUrl(redisUrl)
  const rawQueue = new BullQueue(name, { connection })
  const events = new QueueEvents(name, { connection })
  const options = { connection: { url: redisUrl }, attempts: 1 }
  const reader = createQueue(name, 'async', options)
  process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE = 'write'
  const writer = createQueue(name, 'async', options)
  process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE = 'read-only'
  delete process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY
  const unconfiguredReader = createQueue(name, 'async', options)
  try {
    const jobId = await writer.enqueue(webhook)
    const unexpectedHandler = jest.fn()
    await unconfiguredReader.process(unexpectedHandler)
    const job = await rawQueue.getJob(jobId)
    if (!job) throw new Error('[internal] Webhook job was not queued')
    const deadline = Date.now() + 10_000
    while (await job.getState() !== 'delayed') {
      if (Date.now() >= deadline) throw new Error('[internal] Unreadable job was not deferred')
      await delay(25)
    }
    expect(unexpectedHandler).not.toHaveBeenCalled()
    await expect(rawQueue.getJob(jobId)).resolves.toMatchObject({ attemptsMade: 0 })
    await unconfiguredReader.close()

    await events.waitUntilReady()
    const handled = jest.fn()
    const finished = job.waitUntilFinished(events, 5_000)
    await Promise.all([
      finished,
      (async () => {
        await reader.process(handled)
        await job.promote()
      })(),
    ])
    expect(handled).toHaveBeenCalledWith(
      expect.objectContaining({ payload: webhook }),
      expect.objectContaining({ jobId, attemptNumber: 1 }),
    )
  } finally {
    await unconfiguredReader.close()
    await reader.close()
    await events.close()
    await rawQueue.obliterate({ force: true })
    await rawQueue.close()
    await writer.close()
  }
}, 20_000)
