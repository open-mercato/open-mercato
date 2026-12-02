import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { queueDriver as localDriver } from '@open-mercato/queue-provider-local'
import localMetadata from '@open-mercato/queue-provider-local/package.json'
import { queueDriver as bullmqDriver } from '@open-mercato/queue-provider-bullmq'
import bullmqMetadata from '@open-mercato/queue-provider-bullmq/package.json'
import { createLocalQueue } from '../strategies/local'
import { createAsyncQueue } from '../strategies/async'

describe('default queue provider packages', () => {
  it('exposes published default descriptors and retains the legacy strategies', () => {
    expect(localDriver).toMatchObject({
      ...localMetadata.openMercato.queueDriver,
      packageVersion: localMetadata.version,
      strategy: 'local',
      createQueue: createLocalQueue,
    })
    expect(bullmqDriver).toMatchObject({
      ...bullmqMetadata.openMercato.queueDriver,
      packageVersion: bullmqMetadata.version,
      strategy: 'async',
      createQueue: createAsyncQueue,
    })
  })

  it('uses the same local directory in producers and probes across independent handles', async () => {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), 'om-local-queue-provider-'))
    const writer = createLocalQueue<{ value: number }>('example', { baseDir })
    const reader = localDriver.createQueue<{ value: number }>('example', { baseDir })
    try {
      await writer.enqueue({ value: 7 })
      await expect(localDriver.probe('example', { baseDir })).resolves.toMatchObject({ ready: 1, strategy: 'local' })
      const handled = jest.fn()
      await expect(reader.process(handled, { limit: 1 })).resolves.toMatchObject({ processed: 1 })
      expect(handled).toHaveBeenCalledWith(expect.objectContaining({ payload: { value: 7 } }), expect.anything())
      await expect(localDriver.probe('example', { baseDir })).resolves.toMatchObject({ ready: 0 })
    } finally {
      await Promise.all([writer.close(), reader.close()])
      await rm(baseDir, { force: true, recursive: true })
    }
  })

  it('fingerprints a local store consistently across concurrent initialization and distinguishes isolated stores', async () => {
    const first = await mkdtemp(path.join(os.tmpdir(), 'om-local-queue-provider-'))
    const second = await mkdtemp(path.join(os.tmpdir(), 'om-local-queue-provider-'))
    try {
      const [left, right] = await Promise.all([
        localDriver.resourceIdentity('example', { baseDir: first }),
        localDriver.resourceIdentity('example', { baseDir: first }),
      ])
      expect(left).toMatch(/^[0-9a-f]{64}$/)
      expect(right).toBe(left)
      await expect(localDriver.resourceIdentity('example', { baseDir: second })).resolves.not.toBe(left)
      await expect(localDriver.resourceIdentity('another', { baseDir: first })).resolves.not.toBe(left)
    } finally {
      await Promise.all([first, second].map((baseDir) => rm(baseDir, { force: true, recursive: true })))
    }
  })

  it('fingerprints BullMQ resources with host, port, database and name while ignoring credentials', async () => {
    const original = await bullmqDriver.resourceIdentity('example', {
      connection: { url: 'redis://operator:one@queue.example.test:6379/4' },
    })
    expect(original).toMatch(/^[0-9a-f]{64}$/)
    await expect(bullmqDriver.resourceIdentity('example', {
      connection: { host: 'queue.example.test', port: 6379, db: 4, password: 'two' },
    })).resolves.toBe(original)
    await expect(bullmqDriver.resourceIdentity('example', {
      connection: { host: 'queue.example.test', port: 6379, db: 5 },
    })).resolves.not.toBe(original)
    await expect(bullmqDriver.resourceIdentity('another', {
      connection: { host: 'queue.example.test', port: 6379, db: 4 },
    })).resolves.not.toBe(original)
  })
})
