import { encryptWithAesGcm } from '../aes'
import type { KmsService, TenantDek } from '../kms'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'

const SCOPE_ID = 'tenant-isolation-scope'
const SOURCE_KEY = Buffer.alloc(32, 0x11).toString('base64')
const SOURCE_ALT_KEY = Buffer.alloc(32, 0x22).toString('base64')
const TARGET_KEY = Buffer.alloc(32, 0x33).toString('base64')

function makeDek(key: string, tenantId = SCOPE_ID): TenantDek {
  return { tenantId, key, fetchedAt: Date.now() }
}

function makeEm() {
  return {
    execute: async () => [
      {
        entity_id: 'customers:customer_person_profile',
        tenant_id: SCOPE_ID,
        organization_id: null,
        fields_json: [{ field: 'first_name' }],
      },
    ],
  } as never
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  process.env.TENANT_DATA_ENCRYPTION = 'true'
  TenantDataEncryptionService.resetProcessKeyCachesForTests()
})

afterEach(() => {
  TenantDataEncryptionService.resetProcessKeyCachesForTests()
})

describe('TenantDataEncryptionService isolatedKeyCache maintenance isolation', () => {
  it('resolves and verifies a distinct target DEK without reading or mutating a warm ordinary primary cache', async () => {
    const sourceGet = jest.fn(async () => makeDek(SOURCE_KEY))
    const sourceKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: sourceGet,
      createTenantDek: async () => makeDek(SOURCE_KEY),
    }
    const serving = new TenantDataEncryptionService(makeEm(), { kms: sourceKms })
    expect((await serving.getWriteDek(SCOPE_ID))?.key).toBe(SOURCE_KEY)
    expect(sourceGet).toHaveBeenCalledTimes(1)

    const targetGet = jest.fn(async () => makeDek(TARGET_KEY))
    const targetKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: targetGet,
      createTenantDek: async () => {
        throw new Error('maintenance must not provision')
      },
    }
    const maintenance = new TenantDataEncryptionService(makeEm(), {
      kms: targetKms,
      isolatedKeyCache: true,
      strictProvider: true,
    })

    const targetCiphertext = encryptWithAesGcm('target-secret', TARGET_KEY).value
    const decrypted = await maintenance.decryptEntityPayload(
      'customers:customer_person_profile',
      { first_name: targetCiphertext },
      SCOPE_ID,
    )
    expect(targetGet).toHaveBeenCalledTimes(1)
    expect(decrypted.first_name).toBe('target-secret')

    // Ordinary serving cache still holds SOURCE_KEY and was not replaced or invalidated
    expect((await serving.getWriteDek(SCOPE_ID))?.key).toBe(SOURCE_KEY)
    expect(sourceGet).toHaveBeenCalledTimes(1)
  })

  it('completes target verification independently while an ordinary source lookup is still in flight', async () => {
    const gate = deferred<TenantDek | null>()
    const sourceKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: () => gate.promise,
      createTenantDek: () => gate.promise,
    }
    const serving = new TenantDataEncryptionService(makeEm(), { kms: sourceKms })
    const inflightSource = serving.getWriteDek(SCOPE_ID)

    const targetGet = jest.fn(async () => makeDek(TARGET_KEY))
    const targetKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: targetGet,
      createTenantDek: async () => null,
    }
    const maintenance = new TenantDataEncryptionService(makeEm(), {
      kms: targetKms,
      isolatedKeyCache: true,
      strictProvider: true,
    })

    const targetCiphertext = encryptWithAesGcm('inflight-target', TARGET_KEY).value
    const decrypted = await maintenance.decryptEntityPayload(
      'customers:customer_person_profile',
      { first_name: targetCiphertext },
      SCOPE_ID,
    )
    expect(decrypted.first_name).toBe('inflight-target')
    expect(targetGet).toHaveBeenCalledTimes(1)

    gate.resolve(makeDek(SOURCE_KEY))
    expect((await inflightSource)?.key).toBe(SOURCE_KEY)
  })

  it('fails target verification when target KMS is unavailable even if ordinary source cache is warm', async () => {
    const sourceKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => makeDek(SOURCE_KEY),
      createTenantDek: async () => makeDek(SOURCE_KEY),
    }
    const serving = new TenantDataEncryptionService(makeEm(), { kms: sourceKms })
    expect((await serving.getWriteDek(SCOPE_ID))?.key).toBe(SOURCE_KEY)

    const unavailableTarget: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => {
        throw new Error('target-kms-unavailable')
      },
      createTenantDek: async () => null,
    }
    const maintenance = new TenantDataEncryptionService(makeEm(), {
      kms: unavailableTarget,
      isolatedKeyCache: true,
      strictProvider: true,
    })

    await expect(maintenance.getReadDeks(SCOPE_ID)).rejects.toThrow('target-kms-unavailable')
  })

  it('bypasses both warm and in-flight alternate read-key list caches', async () => {
    const sourceListCalls = jest.fn(async () => [makeDek(SOURCE_KEY), makeDek(SOURCE_ALT_KEY)])
    const sourceKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => makeDek(SOURCE_KEY),
      createTenantDek: async () => makeDek(SOURCE_KEY),
      getTenantReadDeks: sourceListCalls,
    }
    const serving = new TenantDataEncryptionService(makeEm(), { kms: sourceKms })
    const warmList = await serving.getReadDeks(SCOPE_ID)
    expect(warmList.map((entry) => entry.key)).toEqual([SOURCE_KEY, SOURCE_ALT_KEY])

    const targetListCalls = jest.fn(async () => [makeDek(TARGET_KEY)])
    const targetKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => makeDek(TARGET_KEY),
      createTenantDek: async () => makeDek(TARGET_KEY),
      getTenantReadDeks: targetListCalls,
    }
    const maintenance = new TenantDataEncryptionService(makeEm(), {
      kms: targetKms,
      isolatedKeyCache: true,
      strictProvider: true,
    })
    const targetList = await maintenance.getReadDeks(SCOPE_ID)
    expect(targetList.map((entry) => entry.key)).toEqual([TARGET_KEY])
    expect(targetListCalls).toHaveBeenCalledTimes(1)

    // Now test with an in-flight alternate read-key list lookup on the ordinary cache
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    const listGate = deferred<TenantDek[]>()
    const inflightSourceKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => makeDek(SOURCE_KEY),
      createTenantDek: async () => makeDek(SOURCE_KEY),
      getTenantReadDeks: () => listGate.promise,
    }
    const serving2 = new TenantDataEncryptionService(makeEm(), { kms: inflightSourceKms })
    const inflightList = serving2.getReadDeks(SCOPE_ID)

    const maintenance2 = new TenantDataEncryptionService(makeEm(), {
      kms: targetKms,
      isolatedKeyCache: true,
      strictProvider: true,
    })
    expect((await maintenance2.getReadDeks(SCOPE_ID)).map((entry) => entry.key)).toEqual([TARGET_KEY])
    expect(targetListCalls).toHaveBeenCalledTimes(2)

    listGate.resolve([makeDek(SOURCE_KEY), makeDek(SOURCE_ALT_KEY)])
    expect((await inflightList).map((entry) => entry.key)).toEqual([SOURCE_KEY, SOURCE_ALT_KEY])
  })

  it('invokes target resolver during same-DEK rewrap even when raw key bytes match source', async () => {
    const sourceKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => makeDek(SOURCE_KEY),
      createTenantDek: async () => makeDek(SOURCE_KEY),
    }
    const serving = new TenantDataEncryptionService(makeEm(), { kms: sourceKms })
    expect((await serving.getWriteDek(SCOPE_ID))?.key).toBe(SOURCE_KEY)

    const targetGet = jest.fn(async () => makeDek(SOURCE_KEY))
    const targetKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: targetGet,
      createTenantDek: async () => null,
    }
    const maintenance = new TenantDataEncryptionService(makeEm(), {
      kms: targetKms,
      isolatedKeyCache: true,
      strictProvider: true,
    })

    const resolved = await maintenance.getReadDeks(SCOPE_ID)
    expect(targetGet).toHaveBeenCalledTimes(1)
    expect(resolved.map((entry) => entry.key)).toEqual([SOURCE_KEY])
  })
})
