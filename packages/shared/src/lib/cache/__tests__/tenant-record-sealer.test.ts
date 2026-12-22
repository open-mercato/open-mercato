import { createCipheriv, hkdf, hkdfSync, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { createKmsTenantKeys, createTenantCacheRecordSealer } from '../tenant-record-sealer'
import { encryptWithAesGcm, generateDek } from '../../encryption/aes'

const deriveHkdf = promisify(hkdf)

describe('tenant cache record sealer key resolution', () => {
  const priorEncryption = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    jest.useRealTimers()
    if (priorEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = priorEncryption
  })

  it('coalesces failed lookups, backs off, then retries once and reuses the service', async () => {
    jest.useFakeTimers({ now: 0 })
    const tenantId = 'cache-tenant'
    const key = { tenantId, key: generateDek(), fetchedAt: 0 }
    const keys = {
      getDek: jest.fn(async () => key),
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

  it('skips sealing when TENANT_DATA_ENCRYPTION is disabled', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const resolveKeys = jest.fn(async () => ({
      getDek: async () => ({ tenantId: 'cache-tenant', key: generateDek(), fetchedAt: 0 }),
    }))
    const sealer = createTenantCacheRecordSealer(resolveKeys)
    await expect(sealer.seal('cache-tenant', 'sample')).resolves.toBeNull()
    expect(resolveKeys).not.toHaveBeenCalled()
  })
})

describe('tenant cache record envelopes', () => {
  const priorEncryption = process.env.TENANT_DATA_ENCRYPTION
  const tenantId = 'cache-tenant'
  const dek = { tenantId, key: generateDek(), fetchedAt: 0 }
  const sealer = createTenantCacheRecordSealer(async () => ({
    getDek: async () => dek,
  }))

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (priorEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = priorEncryption
  })

  it('derives a fresh encryption key for each sealed record', async () => {
    const first = await sealer.seal(tenantId, 'sample')
    const second = await sealer.seal(tenantId, 'sample')
    if (first === null || second === null) throw new Error('[internal] Expected sealed records')
    const [, firstSalt] = first.split(':')
    const [, secondSalt] = second.split(':')
    const salt = Buffer.from(firstSalt, 'base64')
    expect(first).toMatch(/^v2:/)
    expect(salt).toHaveLength(32)
    expect(firstSalt).not.toBe(secondSalt)
    await expect(sealer.open(tenantId, first)).resolves.toBe('sample')
    await expect(sealer.open(tenantId, second)).resolves.toBe('sample')
  })

  it('reads legacy unsalted v1 records', async () => {
    const key = Buffer.from(hkdfSync(
      'sha256', Buffer.from(dek.key, 'base64'), '', 'open-mercato:cache-record:v1', 32,
    )).toString('base64')
    const legacy = encryptWithAesGcm('legacy sample', key).raw
    await expect(sealer.open(tenantId, legacy)).resolves.toBe('legacy sample')
  })

  it('derives v2 and legacy v1 keys asynchronously with identical envelope parameters', async () => {
    const sealed = await sealer.seal(tenantId, 'async-v2-payload')
    if (sealed === null) throw new Error('[internal] Expected sealed record')
    const [prefix, encodedSalt] = sealed.split(':')
    expect(prefix).toBe('v2')
    const salt = Buffer.from(encodedSalt, 'base64')
    const expectedV2Key = Buffer.from(
      await deriveHkdf('sha256', Buffer.from(dek.key, 'base64'), salt, 'open-mercato:cache-record:v2', 32),
    ).toString('base64')
    const manualV2 = `v2:${encodedSalt}:${encryptWithAesGcm('manual-v2-payload', expectedV2Key).raw}`
    await expect(sealer.open(tenantId, sealed)).resolves.toBe('async-v2-payload')
    await expect(sealer.open(tenantId, manualV2)).resolves.toBe('manual-v2-payload')

    const expectedV1Key = Buffer.from(
      await deriveHkdf('sha256', Buffer.from(dek.key, 'base64'), '', 'open-mercato:cache-record:v1', 32),
    ).toString('base64')
    const legacy = encryptWithAesGcm('async-v1-payload', expectedV1Key).raw
    await expect(sealer.open(tenantId, legacy)).resolves.toBe('async-v1-payload')

    const concurrent = await Promise.all([
      sealer.seal(tenantId, 'concurrent-a'),
      sealer.seal(tenantId, 'concurrent-b'),
    ])
    expect(concurrent[0]).toMatch(/^v2:/)
    expect(concurrent[1]).toMatch(/^v2:/)
    await expect(Promise.all([
      sealer.open(tenantId, concurrent[0]!),
      sealer.open(tenantId, concurrent[1]!),
    ])).resolves.toEqual(['concurrent-a', 'concurrent-b'])
  })

  it('rejects invalid tenant DEK lengths cleanly', async () => {
    const invalidSealer = createTenantCacheRecordSealer(async () => ({
      getDek: async () => ({ tenantId, key: Buffer.from('short').toString('base64'), fetchedAt: 0 }),
    }))
    await expect(invalidSealer.seal(tenantId, 'sample')).rejects.toThrow('Invalid tenant cache encryption key')
  })

  it('supports optional getReadDeks fallback across rotation', async () => {
    const rotated = { tenantId, key: generateDek(), fetchedAt: 1 }
    const rotatingSealer = createTenantCacheRecordSealer(async () => ({
      getDek: async () => rotated,
      getReadDeks: async () => [rotated, dek],
    }))
    const sealedWithOld = await sealer.seal(tenantId, 'before-rotation')
    if (sealedWithOld === null) throw new Error('[internal] Expected sealed record')
    await expect(rotatingSealer.open(tenantId, sealedWithOld)).resolves.toBe('before-rotation')
  })

  it('rejects authenticated payloads containing invalid UTF-8 bytes', async () => {
    const salt = randomBytes(32)
    const derivedKey = Buffer.from(hkdfSync(
      'sha256', Buffer.from(dek.key, 'base64'), salt, 'open-mercato:cache-record:v2', 32,
    ))
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', derivedKey, iv)
    const ciphertext = Buffer.concat([cipher.update(Buffer.from([0xc3, 0x28])), cipher.final()])
    const tag = cipher.getAuthTag()
    const invalidUtf8Envelope = `v2:${salt.toString('base64')}:${iv.toString('base64')}:${ciphertext.toString('base64')}:${tag.toString('base64')}:v1`
    await expect(sealer.open(tenantId, invalidUtf8Envelope)).resolves.toBeNull()
  })

  it('rejects non-canonical base64 inside v2 envelopes', async () => {
    const sealed = await sealer.seal(tenantId, 'sample')
    if (sealed === null) throw new Error('[internal] Expected sealed record')
    const [prefix, salt, iv, ciphertext, tag, version] = sealed.split(':')
    const nonCanonical = [prefix, salt, `${iv}\n`, ciphertext, tag, version].join(':')
    await expect(sealer.open(tenantId, nonCanonical)).resolves.toBeNull()
  })

  it('throws ENCRYPTION_UNAVAILABLE when opening with no read keys', async () => {
    const keyless = createTenantCacheRecordSealer(async () => ({
      getDek: async () => null,
    }))
    await expect(keyless.open(tenantId, 'not-openable')).rejects.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
  })

  it('caches KMS DEKs in memory with a 15-minute TTL via createKmsTenantKeys', async () => {
    jest.useFakeTimers({ now: 0 })
    const getTenantDek = jest.fn(async (id: string) => ({
      tenantId: id,
      key: generateDek(),
      fetchedAt: Date.now(),
    }))
    const keys = createKmsTenantKeys({ getTenantDek })
    const first = await keys.getDek('tenant-1')
    const second = await keys.getDek('tenant-1')
    expect(second).toBe(first)
    expect(getTenantDek).toHaveBeenCalledTimes(1)

    jest.setSystemTime(15 * 60 * 1000 + 1)
    await keys.getDek('tenant-1')
    expect(getTenantDek).toHaveBeenCalledTimes(2)
    await expect(keys.getDek(null)).resolves.toBeNull()
    jest.useRealTimers()
  })
})
