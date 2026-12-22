import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { createTenantCacheRecordSealer } from '@open-mercato/shared/lib/cache/tenant-record-sealer'
import { createCacheService, purgeConfiguredCachePatternsAcrossTenantScopes } from '../service'
import { createJsonFileStrategy } from '../strategies/jsonfile'
import { createSqliteStrategy } from '../strategies/sqlite'
import { runWithCacheTenant } from '../tenantContext'

const tenantId = 'c801ef04-baca-4ac0-a6a4-4aebccbc760d'
const secondTenantId = 'cfe733d0-ad50-49f6-8ca6-587fc064ac48'
const logicalKey = 'nav:contains-private-search'
const response = { items: [{ email: 'sample-person@example.invalid', enabled: false }] }

describe('persistent cache record sealing', () => {
  const priorMode = process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
  const priorEncryption = process.env.TENANT_DATA_ENCRYPTION
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'om-cache-sealing-'))
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(async () => {
    if (priorMode === undefined) delete process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
    else process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = priorMode
    if (priorEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = priorEncryption
    await rm(directory, { recursive: true, force: true })
  })

  function createKeys() {
    const initial = { tenantId, key: generateDek(), fetchedAt: 0 }
    let current = initial
    const keys = {
      getDek: jest.fn(async () => current),
      getReadDeks: jest.fn(async () => [current, initial]),
    }
    return {
      keys,
      sealer: createTenantCacheRecordSealer(async () => keys),
      rotate() { current = { ...initial, key: generateDek() } },
    }
  }

  it('seals a JSON-file value and its logical key, reads across rotation and invalidates by tag', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const { keys, sealer, rotate } = createKeys()
    const jsonFilePath = join(directory, 'cache.json')
    const cache = createCacheService({ strategy: 'jsonfile', jsonFilePath, recordSealer: sealer })

    await runWithCacheTenant(tenantId, async () => {
      await cache.set(logicalKey, response, { tags: ['navigation'] })
      const stored = await readFile(jsonFilePath, 'utf8')
      expect(stored).toContain('sealed:v1:')
      expect(stored).not.toContain(logicalKey)
      expect(stored).not.toContain(response.items[0].email)
      expect(keys.getDek).toHaveBeenCalledWith(tenantId)
      await expect(cache.get(logicalKey)).resolves.toEqual(response)
      expect(keys.getReadDeks).not.toHaveBeenCalled()
      rotate()
      await expect(cache.get(logicalKey)).resolves.toEqual(response)
      await expect(cache.keys('nav:*')).resolves.toEqual([logicalKey])
      await expect(cache.has(logicalKey)).resolves.toBe(true)
      await expect(cache.deleteByTags(['navigation'])).resolves.toBe(1)
      await expect(cache.get(logicalKey)).resolves.toBeNull()
    })
    await cache.close?.()
  })

  it('reads legacy entries during compatibility, ignores them in write mode and sweeps both layouts', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'off'
    const jsonFilePath = join(directory, 'cache.json')
    const options = { strategy: 'jsonfile' as const, jsonFilePath }
    const legacy = createCacheService(options)
    await runWithCacheTenant(tenantId, () => legacy.set('nav:legacy', response))
    await legacy.close?.()

    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const { sealer } = createKeys()
    const writer = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, async () => {
      await expect(writer.get('nav:legacy')).resolves.toBeNull()
      await expect(writer.has('nav:legacy')).resolves.toBe(false)
      await writer.set(logicalKey, response)
      await writer.set('nav:sealed-only-in-first-tenant', 'first')
    })
    await runWithCacheTenant(secondTenantId, () => writer.set('keep:unrelated', true))
    await writer.close?.()

    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'read-only'
    const reader = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, async () => {
      await expect(reader.get('nav:legacy')).resolves.toEqual(response)
      await expect(reader.get(logicalKey)).resolves.toEqual(response)
    })
    await expect(purgeConfiguredCachePatternsAcrossTenantScopes(['nav:*'], { ...options, recordSealer: sealer })).resolves.toBe(3)
    await runWithCacheTenant(tenantId, () => expect(reader.keys()).resolves.toEqual([]))
    await runWithCacheTenant(secondTenantId, () => expect(reader.get('keep:unrelated')).resolves.toBe(true))
    await reader.close?.()
  })

  it('enumerates sealed and legacy entries side by side in read-only mode, preferring the sealed copy', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'off'
    const jsonFilePath = join(directory, 'cache.json')
    const options = { strategy: 'jsonfile' as const, jsonFilePath }
    const legacy = createCacheService(options)
    await runWithCacheTenant(tenantId, async () => {
      await legacy.set('nav:legacy-only', 'legacy')
      await legacy.set('nav:both', 'legacy-copy')
    })
    await legacy.close?.()

    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const { sealer } = createKeys()
    const writer = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, async () => {
      await writer.set('nav:both', 'sealed-copy')
      await writer.set('nav:sealed-only', 'sealed')
    })
    await writer.close?.()

    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'read-only'
    const reader = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, async () => {
      await expect(reader.has('nav:legacy-only')).resolves.toBe(true)
      await expect(reader.has('nav:sealed-only')).resolves.toBe(true)
      await expect(reader.get('nav:both')).resolves.toBe('sealed-copy')
      await expect(reader.keys('nav:*').then((keys) => keys.sort())).resolves.toEqual(['nav:both', 'nav:legacy-only', 'nav:sealed-only'])
      await expect(reader.stats()).resolves.toMatchObject({ size: 3, expired: 0 })
    })
    await reader.close?.()

    const keyless = createCacheService(options)
    await runWithCacheTenant(tenantId, async () => {
      await expect(keyless.has('nav:sealed-only')).resolves.toBe(false)
      await expect(keyless.keys('nav:*').then((keys) => keys.sort())).resolves.toEqual(['nav:both', 'nav:legacy-only'])
      await expect(keyless.stats()).resolves.toMatchObject({ size: 2 })
    })
    await keyless.close?.()
  })

  it('skips sealed records without a sealer during structural purge while still purging matching legacy entries', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'off'
    const jsonFilePath = join(directory, 'cache.json')
    const options = { strategy: 'jsonfile' as const, jsonFilePath }
    const legacy = createCacheService(options)
    await runWithCacheTenant(tenantId, async () => {
      await legacy.set('nav:legacy', response)
      await legacy.set('keep:legacy', true)
    })
    await legacy.close?.()

    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const { sealer } = createKeys()
    const writer = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, () => writer.set(logicalKey, response))
    await runWithCacheTenant(secondTenantId, () => writer.set('keep:sealed', true))
    await writer.close?.()

    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'read-only'
    const onSealingIssue = jest.fn()
    await expect(purgeConfiguredCachePatternsAcrossTenantScopes(['nav:*'], { ...options, onSealingIssue })).resolves.toBe(1)
    expect(onSealingIssue).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'open',
      reason: 'key_unavailable',
      strategy: 'jsonfile',
    }))
    const reader = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, async () => {
      await expect(reader.keys().then((keys) => keys.sort())).resolves.toEqual(['keep:legacy', logicalKey])
      await expect(reader.get('nav:legacy')).resolves.toBeNull()
      await expect(reader.get(logicalKey)).resolves.toEqual(response)
    })
    await runWithCacheTenant(secondTenantId, () => expect(reader.get('keep:sealed')).resolves.toBe(true))
    await reader.close?.()
  })

  it('does not delete unrelated sealed records when the sealer returns ENCRYPTION_UNAVAILABLE during a narrow purge', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const jsonFilePath = join(directory, 'cache.json')
    const options = { strategy: 'jsonfile' as const, jsonFilePath }
    const { sealer } = createKeys()
    const writer = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, async () => {
      await writer.set('billing:invoice-summary', { total: 42 })
      await writer.set('catalog:pricing-snapshot', { sku: 'ABC-1' })
    })
    await runWithCacheTenant(secondTenantId, () => writer.set('keep:other-tenant', { ok: true }))
    await writer.close?.()

    let kmsUnavailable = true
    const flakySealer = {
      seal: (tId: string, plaintext: string) => sealer.seal(tId, plaintext),
      open: async (tId: string, ciphertext: string) => {
        if (kmsUnavailable) {
          throw Object.assign(new Error('KMS temporarily unavailable'), { code: 'ENCRYPTION_UNAVAILABLE' })
        }
        return sealer.open(tId, ciphertext)
      },
    }
    const onSealingIssue = jest.fn()
    await expect(
      purgeConfiguredCachePatternsAcrossTenantScopes(['nav:*'], { ...options, recordSealer: flakySealer, onSealingIssue }),
    ).resolves.toBe(0)
    expect(onSealingIssue).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'open',
      reason: 'key_unavailable',
      strategy: 'jsonfile',
    }))

    kmsUnavailable = false
    const reader = createCacheService({ ...options, recordSealer: flakySealer })
    await runWithCacheTenant(tenantId, async () => {
      await expect(reader.get('billing:invoice-summary')).resolves.toEqual({ total: 42 })
      await expect(reader.get('catalog:pricing-snapshot')).resolves.toEqual({ sku: 'ABC-1' })
    })
    await runWithCacheTenant(secondTenantId, () => expect(reader.get('keep:other-tenant')).resolves.toEqual({ ok: true }))
    await reader.close?.()
  })

  it('skips and reports a corrupted sealed record during a narrow purge while deleting only verified matches', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const jsonFilePath = join(directory, 'cache.json')
    const options = { strategy: 'jsonfile' as const, jsonFilePath }
    const { sealer } = createKeys()
    const writer = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, async () => {
      await writer.set('nav:healthy', response)
      await writer.set('keep:corrupt-target', { intact: true })
      await writer.set('keep:healthy', { intact: true })
    })
    await writer.close?.()

    // Corrupt one sealed metadata record so its logical key cannot be authenticated.
    const raw = createJsonFileStrategy(jsonFilePath)
    const metaKeys = (await raw.keys()).filter((key) => key.includes(':meta:'))
    expect(metaKeys).toHaveLength(3)
    let corruptedMetaKey: string | null = null
    for (const metaKey of metaKeys) {
      const stored = await raw.get(metaKey) as { ciphertext?: string } | null
      const opened = stored?.ciphertext ? await sealer.open(tenantId, stored.ciphertext) : null
      if (opened && opened.includes('keep:corrupt-target')) {
        corruptedMetaKey = metaKey
        await raw.set(metaKey, { ciphertext: 'corrupted-not-valid-envelope' })
        break
      }
    }
    expect(corruptedMetaKey).not.toBeNull()
    await raw.close?.()

    const onSealingIssue = jest.fn()
    await expect(
      purgeConfiguredCachePatternsAcrossTenantScopes(['nav:*'], { ...options, recordSealer: sealer, onSealingIssue }),
    ).resolves.toBe(1)
    expect(onSealingIssue).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'open',
      reason: 'unreadable',
      strategy: 'jsonfile',
    }))

    // The corrupted record's physical entries remain untouched (unknown key is never treated as matching nav:*),
    // the healthy matching nav:* entry is deleted, and the unrelated healthy entry survives.
    const rawAfter = createJsonFileStrategy(jsonFilePath)
    await expect(rawAfter.get(corruptedMetaKey!)).resolves.toEqual({ ciphertext: 'corrupted-not-valid-envelope' })
    await rawAfter.close?.()

    const reader = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, async () => {
      await expect(reader.get('nav:healthy')).resolves.toBeNull()
      await expect(reader.get('keep:healthy')).resolves.toEqual({ intact: true })
      await expect(reader.get('keep:corrupt-target')).resolves.toEqual({ intact: true })
    })
    await reader.close?.()
  })

  it('rejects a sealed record copied to another physical key', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const { sealer } = createKeys()
    const jsonFilePath = join(directory, 'cache.json')
    const cache = createCacheService({ strategy: 'jsonfile', jsonFilePath, recordSealer: sealer })

    await runWithCacheTenant(tenantId, async () => {
      await cache.set(logicalKey, response)
      await cache.set('nav:other', 'different-value')
      const raw = createJsonFileStrategy(jsonFilePath)
      const valueKeys = (await raw.keys()).filter((key) => key.includes(':k:'))
      expect(valueKeys).toHaveLength(2)
      const records = await Promise.all(valueKeys.map((key) => raw.get(key)))
      expect(JSON.stringify(records)).not.toContain(logicalKey)
      expect(JSON.stringify(records)).not.toContain(response.items[0].email)
      await expect(cache.get(logicalKey)).resolves.toEqual(response)

      await raw.set(valueKeys[0], records[1])
      await raw.set(valueKeys[1], records[0])
      await expect(cache.get(logicalKey)).resolves.toBeNull()
      await expect(cache.has('nav:other')).resolves.toBe(false)
      await expect(cache.delete(logicalKey)).resolves.toBe(true)
      await raw.close?.()
    })
    await cache.close?.()
  })

  it('stores only ciphertext in SQLite and supports keyless exact invalidation', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const { sealer } = createKeys()
    const sqlitePath = join(directory, 'cache.db')
    const cache = createCacheService({ strategy: 'sqlite', sqlitePath, recordSealer: sealer })
    const storage = createSqliteStrategy(sqlitePath)
    try {
      await runWithCacheTenant(tenantId, async () => {
        await cache.set(logicalKey, response)
        await expect(cache.get(logicalKey)).resolves.toEqual(response)
        const records = await Promise.all((await storage.keys()).map((key) => storage.get(key)))
        expect(records).toHaveLength(2)
        expect(records).toEqual([
          expect.objectContaining({ ciphertext: expect.any(String) }),
          expect.objectContaining({ ciphertext: expect.any(String) }),
        ])
        expect(JSON.stringify(records)).not.toContain(logicalKey)
        expect(JSON.stringify(records)).not.toContain(response.items[0].email)
        const withoutKey = createCacheService({ strategy: 'sqlite', sqlitePath })
        try {
          await expect(withoutKey.get(logicalKey)).resolves.toBeNull()
          await expect(withoutKey.delete(logicalKey)).resolves.toBe(true)
          await expect(storage.keys()).resolves.toEqual([])
        } finally {
          await withoutKey.close?.()
        }
      })
    } finally {
      await cache.close?.()
      await storage.close?.()
    }
  })

  it('skips both split writes when a key is unavailable and leaves memory behavior intact', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const jsonFilePath = join(directory, 'cache.json')
    const recordSealer = {
      seal: jest.fn(async () => null),
      open: jest.fn(async () => null),
    }
    const memory = createCacheService({ strategy: 'memory', recordSealer })
    await memory.set(logicalKey, response)
    await expect(memory.get(logicalKey)).resolves.toEqual(response)
    expect(recordSealer.seal).not.toHaveBeenCalled()

    const cache = createCacheService({ strategy: 'jsonfile', jsonFilePath, recordSealer })
    await runWithCacheTenant(tenantId, () => cache.set(logicalKey, response))
    const raw = createJsonFileStrategy(jsonFilePath)
    await expect(raw.keys()).resolves.toEqual([])
    await cache.close?.()
    await raw.close?.()
  })

  it('keeps allowlisted global entries readable in write mode and reports other unscoped fills without keys', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const { sealer } = createKeys()
    const onSealingIssue = jest.fn()
    const jsonFilePath = join(directory, 'cache.json')
    const cache = createCacheService({
      strategy: 'jsonfile',
      jsonFilePath,
      recordSealer: sealer,
      onSealingIssue,
      unsealedGlobalKeyPatterns: ['domain_routing:*'],
    })
    const routing = { tenantId, hostname: 'shop.example.invalid' }

    await cache.set('domain_routing:resolve:shop.example.invalid', routing, { tags: ['domain_routing'] })
    await expect(cache.get('domain_routing:resolve:shop.example.invalid')).resolves.toEqual(routing)
    await expect(cache.has('domain_routing:resolve:shop.example.invalid')).resolves.toBe(true)
    await expect(cache.keys('domain_routing:*')).resolves.toEqual(['domain_routing:resolve:shop.example.invalid'])
    await cache.set('om:cmd-op:operation', response)
    await expect(cache.get('om:cmd-op:operation')).resolves.toBeNull()
    await runWithCacheTenant(tenantId, () => cache.set('domain_routing:resolve:tenant-scoped', routing))

    expect(onSealingIssue).toHaveBeenCalledTimes(1)
    expect(onSealingIssue).toHaveBeenCalledWith({ operation: 'seal', reason: 'unscoped', strategy: 'jsonfile' })
    const stored = await readFile(jsonFilePath, 'utf8')
    expect(stored).not.toContain(response.items[0].email)
    expect(stored).toContain('domain_routing:resolve:shop.example.invalid')
    expect(stored).not.toContain('domain_routing:resolve:tenant-scoped')
    await expect(cache.deleteByTags(['domain_routing'])).resolves.toBe(1)
    await expect(cache.get('domain_routing:resolve:shop.example.invalid')).resolves.toBeNull()
    await cache.close?.()
  })

  it('reports skipped seals once per fill, sealer errors and unreadable records', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const onSealingIssue = jest.fn()
    const failure = new Error('key source unavailable')
    const recordSealer = {
      seal: jest.fn(async () => null),
      open: jest.fn(async () => null),
    }
    const cache = createCacheService({
      strategy: 'jsonfile',
      jsonFilePath: join(directory, 'cache.json'),
      recordSealer,
      onSealingIssue,
    })
    await runWithCacheTenant(tenantId, async () => {
      await cache.set(logicalKey, response)
      expect(onSealingIssue).toHaveBeenCalledTimes(1)
      expect(onSealingIssue).toHaveBeenLastCalledWith({ operation: 'seal', reason: 'key_unavailable', strategy: 'jsonfile' })

      recordSealer.seal.mockRejectedValueOnce(failure).mockResolvedValueOnce('opaque')
      await cache.set(logicalKey, response)
      expect(onSealingIssue).toHaveBeenLastCalledWith({ operation: 'seal', reason: 'error', strategy: 'jsonfile', error: failure })

      recordSealer.seal.mockResolvedValue('opaque')
      await cache.set(logicalKey, response)
      await expect(cache.get(logicalKey)).resolves.toBeNull()
      expect(onSealingIssue).toHaveBeenLastCalledWith({ operation: 'open', reason: 'unreadable', strategy: 'jsonfile' })
    })
    expect(JSON.stringify(onSealingIssue.mock.calls)).not.toContain(tenantId)
    expect(JSON.stringify(onSealingIssue.mock.calls)).not.toContain(logicalKey)
    await cache.close?.()
  })

  it('reports missing read keys as key_unavailable for existing sealed records', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const { sealer } = createKeys()
    const options = { strategy: 'jsonfile' as const, jsonFilePath: join(directory, 'cache.json') }
    const writer = createCacheService({ ...options, recordSealer: sealer })
    await runWithCacheTenant(tenantId, () => writer.set(logicalKey, response))
    await writer.close?.()

    const onSealingIssue = jest.fn()
    const reader = createCacheService({
      ...options,
      recordSealer: createTenantCacheRecordSealer(async () => ({
        getDek: async () => null,
        getReadDeks: async () => [],
      })),
      onSealingIssue,
    })
    await runWithCacheTenant(tenantId, () => expect(reader.get(logicalKey)).resolves.toBeNull())
    expect(onSealingIssue).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'open',
      reason: 'key_unavailable',
      strategy: 'jsonfile',
    }))
    await reader.close?.()
  })

  it('ignores a throwing sealing hook', async () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    const cache = createCacheService({
      strategy: 'jsonfile',
      jsonFilePath: join(directory, 'cache.json'),
      recordSealer: { seal: async () => null, open: async () => null },
      onSealingIssue: () => { throw new Error('hook failed') },
    })
    await expect(runWithCacheTenant(tenantId, () => cache.set(logicalKey, response))).resolves.toBeUndefined()
    await cache.close?.()
  })
})
