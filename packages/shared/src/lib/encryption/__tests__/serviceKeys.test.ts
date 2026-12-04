import {
  requireServiceWriteDek,
  resolveServiceCurrentReadDek,
  resolveServiceReadDeks,
  resolveServiceWriteDek,
  runWithServiceWritePin,
} from '../serviceKeys'
import { resetPlaintextWriteWarningsForTests } from '../tenantDataEncryptionService'
import type { TenantDek } from '../kms'

const dek = (key: string): TenantDek => ({ tenantId: 'tenant-a', key, fetchedAt: 0 })

class GetDekOnlyService {
  private readonly key = 'only'

  async getDek(): Promise<TenantDek> {
    return dek(this.key)
  }
}

describe('tenant encryption service key bridge', () => {
  it('serves reads and writes from getDek on an older replacement', async () => {
    const service = new GetDekOnlyService()

    await expect(resolveServiceWriteDek(service, 'tenant-a')).resolves.toMatchObject({ key: 'only' })
    await expect(resolveServiceReadDeks(service, 'tenant-a')).resolves.toEqual([dek('only')])
    await expect(resolveServiceCurrentReadDek(service, 'tenant-a')).resolves.toMatchObject({ key: 'only' })
  })

  it('prefers the key accessors over getDek', async () => {
    const getDek = jest.fn(async () => dek('legacy'))
    const service = {
      getDek,
      getWriteDek: async () => dek('write'),
      getReadDeks: async () => [dek('read'), dek('older')],
    }

    await expect(resolveServiceWriteDek(service, 'tenant-a')).resolves.toMatchObject({ key: 'write' })
    await expect(resolveServiceCurrentReadDek(service, 'tenant-a')).resolves.toMatchObject({ key: 'read' })
    expect(getDek).not.toHaveBeenCalled()
  })

  it('lists no read keys when getDek has none', async () => {
    await expect(resolveServiceReadDeks({ getDek: async () => null }, 'tenant-a')).resolves.toEqual([])
  })

  it('rejects a service with no key accessor at all', async () => {
    await expect(resolveServiceWriteDek({}, 'tenant-a')).rejects.toThrow('[internal]')
    await expect(resolveServiceReadDeks({}, 'tenant-a')).rejects.toThrow('[internal]')
  })
})

describe('requireServiceWriteDek and runWithServiceWritePin (D42 write bridge)', () => {
  const writeKey = Buffer.alloc(32, 61).toString('base64')
  const originalEnv = { ...process.env }
  const usable = (keyId: string): TenantDek => ({ tenantId: keyId, key: writeKey, fetchedAt: 0 })

  beforeEach(() => {
    process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'yes' }
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete process.env.OM_KMS_DRIVER
    resetPlaintextWriteWarningsForTests()
  })

  afterAll(() => {
    process.env = { ...originalEnv }
  })

  it('delegates to the service requireWriteDek when it has one', async () => {
    const requireWriteDek = jest.fn(async () => usable('t'))
    await expect(requireServiceWriteDek({ requireWriteDek, getDek: jest.fn() }, 't', { secret: true })).resolves.toMatchObject({ key: writeKey })
    expect(requireWriteDek).toHaveBeenCalledWith('t', { secret: true })
  })

  it('prefers getWriteDek over getDek', async () => {
    const getDek = jest.fn(async () => null)
    await expect(requireServiceWriteDek({ getWriteDek: async (keyId) => usable(String(keyId)), getDek }, 't')).resolves.toMatchObject({ key: writeKey })
    expect(getDek).not.toHaveBeenCalled()
  })

  it('a preview without a key returns null and never provisions', async () => {
    const createDek = jest.fn(async (keyId: string) => usable(keyId))
    await expect(requireServiceWriteDek({ getDek: async () => null, createDek }, 't', { createIfMissing: false })).resolves.toBeNull()
    expect(createDek).not.toHaveBeenCalled()
  })

  it('does not provision while the service reports itself disabled', async () => {
    const createDek = jest.fn(async (keyId: string) => usable(keyId))
    await expect(requireServiceWriteDek({ isEnabled: () => false, getDek: async () => null, createDek }, 't'))
      .rejects.toMatchObject({ status: 503 })
    expect(createDek).not.toHaveBeenCalled()
  })

  it('treats a key that is not 32 bytes as no key', async () => {
    await expect(requireServiceWriteDek({ getDek: async () => ({ tenantId: 't', key: 'short', fetchedAt: 0 }) }, 't'))
      .rejects.toMatchObject({ status: 503 })
  })

  it('rejects a secret without a key even under plaintext', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    await expect(requireServiceWriteDek({ getDek: async () => null }, 't')).resolves.toBeNull()
    await expect(requireServiceWriteDek({ getDek: async () => null }, 't', { secret: true })).rejects.toMatchObject({ status: 503 })
  })

  it('returns null with encryption off or without a key id', async () => {
    const getDek = jest.fn(async () => null)
    await expect(requireServiceWriteDek({ getDek }, null)).resolves.toBeNull()
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    await expect(requireServiceWriteDek({ getDek }, 't')).resolves.toBeNull()
    expect(getDek).not.toHaveBeenCalled()
  })

  it('uses the service pin when it has runWithPinnedWriteDek', async () => {
    const runWithPinnedWriteDek = jest.fn(async <T,>(_keyId: string | null | undefined, fn: () => Promise<T> | T) => fn())
    await expect(runWithServiceWritePin({ runWithPinnedWriteDek }, 't', async () => 'done')).resolves.toBe('done')
    expect(runWithPinnedWriteDek).toHaveBeenCalledTimes(1)
  })

  it('checks once and runs unpinned without runWithPinnedWriteDek; refuses before the work under reject', async () => {
    const work = jest.fn(async () => 'done')
    const getDek = jest.fn(async (keyId: string | null | undefined) => usable(String(keyId)))
    await expect(runWithServiceWritePin({ getDek }, 't', work)).resolves.toBe('done')
    expect(getDek).toHaveBeenCalledTimes(1)

    work.mockClear()
    await expect(runWithServiceWritePin({ getDek: async () => null }, 't', work)).rejects.toMatchObject({ status: 503 })
    expect(work).not.toHaveBeenCalled()
  })
})
