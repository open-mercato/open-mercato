import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { createPartStorage, type PartStorageDriver } from '../lib/partStorage'
import type { SealedPart } from '../lib/zipPartWriter'

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: null }

let dir: string
let part: SealedPart

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-storage-'))
  const filePath = path.join(dir, 'run-part-0001.zip')
  fs.writeFileSync(filePath, 'zip-bytes')
  part = { seq: 1, filePath, fileName: 'part-0001.zip', sizeBytes: 9, sha256: 'x', entries: 1, oversize: false, attachmentIds: [] }
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString()
}

describe('createPartStorage', () => {
  it('streams uploads into the private data_exit partition and retries transient failures', async () => {
    const calls: Array<{ partitionCode: string; fileName: string; body: string }> = []
    let failures = 1
    const driver: PartStorageDriver = {
      store: jest.fn(),
      async storeStream(payload) {
        const body = await text(payload.stream)
        if (failures-- > 0) throw new Error('503')
        calls.push({ partitionCode: payload.partitionCode, fileName: payload.fileName, body })
        return { storagePath: 'key-1' }
      },
      read: jest.fn(),
      delete: jest.fn(),
    }
    const storage = createPartStorage({ resolveDriver: async () => driver, backoffMs: 1 })
    await expect(storage.upload('run-1', scope, part)).resolves.toBe('key-1')
    expect(calls).toEqual([{ partitionCode: 'data_exit', fileName: 'data-exit-run-1-1-part-0001.zip', body: 'zip-bytes' }])
    expect(driver.store).not.toHaveBeenCalled()
  })

  it('fails with storage_unavailable after the last attempt', async () => {
    const driver: PartStorageDriver = {
      store: async () => {
        throw new Error('down')
      },
      read: jest.fn(),
      delete: jest.fn(),
    }
    const storage = createPartStorage({ resolveDriver: async () => driver, backoffMs: 1, maxAttempts: 2 })
    await expect(storage.upload('run-1', scope, part)).rejects.toMatchObject({ code: 'storage_unavailable' })
  })

  it('falls back to buffered store/read for drivers without streams and warns once', async () => {
    const warn = jest.fn()
    const objects = new Map<string, Buffer>()
    const driver: PartStorageDriver = {
      async store(payload) {
        objects.set(payload.fileName, payload.buffer)
        return { storagePath: payload.fileName }
      },
      async read(_partition, key) {
        return { buffer: objects.get(key) as Buffer }
      },
      delete: async (_partition, key) => {
        objects.delete(key)
      },
    }
    const storage = createPartStorage({ resolveDriver: async () => driver, warn })
    const key = await storage.upload('run-1', scope, part)
    await storage.upload('run-1', scope, { ...part, seq: 2 })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(await text(await storage.open(scope, key))).toBe('zip-bytes')
    await storage.remove(scope, key)
    expect(objects.has(key)).toBe(false)
  })
})
