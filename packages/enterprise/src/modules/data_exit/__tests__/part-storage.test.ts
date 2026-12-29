import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { createPartStorage, type PartStorageDriver } from '../lib/partStorage'
import { createContainerPartStorage, ensureDataExitPartition } from '../lib/runService'
import { register as registerDataExitDi } from '../di'
import { createContainer, asValue } from 'awilix'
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

describe('data_exit partition isolation and safety', () => {
  const orgScope = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
  }

  it('ensureDataExitPartition rejects a global data_exit partition marked public', async () => {
    const forkEm = {
      findOne: jest.fn(async () => ({ code: 'data_exit', isPublic: true })),
      create: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn(),
    }
    const em = { fork: () => forkEm } as any

    await expect(ensureDataExitPartition(em)).rejects.toMatchObject({ code: 'storage_unavailable' })
    expect(forkEm.flush).not.toHaveBeenCalled()
  })

  it('ensureDataExitPartition handles concurrent unique-violation insert races and rechecks privacy', async () => {
    const uniqueErr = Object.assign(new Error('duplicate key'), { code: '23505' })
    let findCount = 0
    const forkEm = {
      findOne: jest.fn(async () => {
        findCount += 1
        return findCount === 1 ? null : { code: 'data_exit', isPublic: false }
      }),
      create: jest.fn((_cls: unknown, data: unknown) => data),
      persist: jest.fn(),
      flush: jest.fn(async () => {
        throw uniqueErr
      }),
    }
    const em = { fork: () => forkEm } as any

    await expect(ensureDataExitPartition(em)).resolves.toBeUndefined()
    expect(forkEm.findOne).toHaveBeenCalledTimes(2)
  })

  it('createContainerPartStorage resolves the global data_exit partition without org/tenant scope', async () => {
    const driver: PartStorageDriver = {
      store: jest.fn(async () => ({ storagePath: 'part-key' })),
      read: jest.fn(),
      delete: jest.fn(async () => undefined),
    }
    const resolveForPartition = jest.fn(async () => driver)
    const forkEm = {
      findOne: jest.fn(async () => ({ code: 'data_exit', isPublic: false })),
      create: jest.fn(),
      persist: jest.fn(),
      flush: jest.fn(),
    }
    const container = createContainer().register({
      em: asValue({ fork: () => forkEm }),
      storageDriverFactory: asValue({ resolveForPartition }),
    })

    const storage = createContainerPartStorage(container)
    await storage.upload('run-1', orgScope, part)

    expect(resolveForPartition).toHaveBeenCalledTimes(1)
    expect(resolveForPartition).toHaveBeenCalledWith('data_exit')
  })

  it('dataExitPrivacyHandler resolves the global data_exit partition without org/tenant scope', async () => {
    const driver: PartStorageDriver = {
      store: jest.fn(),
      read: jest.fn(),
      delete: jest.fn(async () => undefined),
    }
    const resolveForPartition = jest.fn(async () => driver)
    const container = createContainer()
    container.register({
      em: asValue({
        fork: () => ({ find: jest.fn(async () => []), findOne: jest.fn(async () => null) }),
        find: jest.fn(async () => [{ id: 'run-1', tenantId: orgScope.tenantId, organizationId: orgScope.organizationId, kind: 'subject', status: 'completed', subjectRequest: { subjects: [{ kind: 'customers:person', id: 'p-1' }] } }]),
      }),
      storageDriverFactory: asValue({ resolveForPartition }),
    })
    registerDataExitDi(container as any)
    const handler = container.resolve('dataExitPrivacyHandler') as any
    expect(handler).toBeDefined()
    expect(resolveForPartition).not.toHaveBeenCalled()
  })
})
