import { hkdfSync } from 'node:crypto'
import { createTenantCacheRecordSealer } from '../tenant-record-sealer'
import { decryptWithAesGcm, encryptWithAesGcm, generateDek } from '../../encryption/aes'

describe('tenant cache record sealer key resolution', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('coalesces failed lookups, backs off, then retries once and reuses the service', async () => {
    jest.useFakeTimers({ now: 0 })
    const tenantId = 'cache-tenant'
    const key = { tenantId, key: generateDek(), fetchedAt: 0 }
    const keys = {
      requireWriteDek: jest.fn(async () => key),
      getCurrentReadDek: jest.fn(async () => key),
      getReadDeks: jest.fn(async () => [key]),
    }
    const resolveKeys = jest.fn(async () => keys).mockRejectedValueOnce(new Error('resolver unavailable'))
    const sealer = createTenantCacheRecordSealer(resolveKeys)

    await Promise.all([
      expect(sealer.seal(tenantId, 'sample')).rejects.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' }),
      expect(sealer.open(tenantId, 'sample')).rejects.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' }),
    ])
    jest.setSystemTime(999)
    await expect(sealer.seal(tenantId, 'sample')).rejects.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(resolveKeys).toHaveBeenCalledTimes(1)

    jest.setSystemTime(1_000)
    const [ciphertext] = await Promise.all([
      sealer.seal(tenantId, 'sample'),
      sealer.seal(tenantId, 'another sample'),
    ])
    if (ciphertext === null) throw new Error('[internal] Expected the recovered sealer to write ciphertext')
    await expect(sealer.open(tenantId, ciphertext)).resolves.toBe('sample')
    expect(resolveKeys).toHaveBeenCalledTimes(2)
  })
})

describe('tenant cache record envelopes', () => {
  const tenantId = 'cache-tenant'
  const dek = { tenantId, key: generateDek(), fetchedAt: 0 }
  const sealer = createTenantCacheRecordSealer(async () => ({
    requireWriteDek: async () => dek,
    getCurrentReadDek: async () => dek,
    getReadDeks: async () => [dek],
  }))

  it('derives a fresh encryption key for each sealed record', async () => {
    const first = await sealer.seal(tenantId, 'sample')
    const second = await sealer.seal(tenantId, 'sample')
    if (first === null || second === null) throw new Error('[internal] Expected sealed records')
    const [, firstSalt, ...firstPayload] = first.split(':')
    const [, secondSalt] = second.split(':')
    const salt = Buffer.from(firstSalt, 'base64')
    expect(first).toMatch(/^v2:/)
    expect(salt).toHaveLength(32)
    expect(firstSalt).not.toBe(secondSalt)
    const key = Buffer.from(hkdfSync(
      'sha256', Buffer.from(dek.key, 'base64'), salt, 'open-mercato:cache-record:v2', 32,
    )).toString('base64')
    expect(decryptWithAesGcm(firstPayload.join(':'), key)).toBe('sample')
    await expect(sealer.open(tenantId, first)).resolves.toBe('sample')
    await expect(sealer.open(tenantId, second)).resolves.toBe('sample')
  })

  it('reads legacy unsalted records', async () => {
    const key = Buffer.from(hkdfSync(
      'sha256', Buffer.from(dek.key, 'base64'), '', 'open-mercato:cache-record:v1', 32,
    )).toString('base64')
    const legacy = encryptWithAesGcm('legacy sample', key).raw
    await expect(sealer.open(tenantId, legacy)).resolves.toBe('legacy sample')
  })
})
