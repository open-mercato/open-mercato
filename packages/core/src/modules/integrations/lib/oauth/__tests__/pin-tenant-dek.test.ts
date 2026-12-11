/** @jest-environment node */
import { decryptWithAesGcm, encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createKmsService, type KmsService, type TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { createCredentialsService, readCredentialRowLayered } from '../../credentials-service'
import { pinTenantDek } from '../pin-tenant-dek'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn().mockResolvedValue([]),
  findOneWithDecryption: jest.fn(),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ENVELOPE_KEY = '__om_encrypted_credentials_blob_v1'
const ENV_NAMES = [
  'TENANT_DATA_ENCRYPTION',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
  'TENANT_DATA_ENCRYPTION_KEY',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'VAULT_KV_PATH',
] as const

type StubKms = KmsService & {
  calls: { getTenantDek: number; createTenantDek: number; invalidateDek: number }
}

function dekFor(tenantId: string, key: string): TenantDek {
  return { tenantId, key, fetchedAt: Date.now() }
}

function createStubKms(answers: {
  existing?: string | null
  created?: string | null
  throws?: Error
}): StubKms {
  const calls = { getTenantDek: 0, createTenantDek: 0, invalidateDek: 0 }
  return {
    calls,
    isHealthy: () => true,
    async getTenantDek(tenantId) {
      calls.getTenantDek += 1
      if (answers.throws) throw answers.throws
      return answers.existing ? dekFor(tenantId, answers.existing) : null
    },
    async createTenantDek(tenantId) {
      calls.createTenantDek += 1
      return answers.created ? dekFor(tenantId, answers.created) : null
    },
    invalidateDek() {
      calls.invalidateDek += 1
    },
  }
}

type PersistedRow = { credentials: Record<string, unknown> }

type MockEntityManager = {
  create: (entity: unknown, data: PersistedRow) => PersistedRow
  persist: (entity: PersistedRow) => MockEntityManager
  flush: () => Promise<void>
  execute: () => Promise<Array<{ id: string; updated_at: Date }>>
  isInTransaction: () => boolean
}

function createMockEntityManager(): { em: MockEntityManager; persisted: PersistedRow[] } {
  const persisted: PersistedRow[] = []
  const em: MockEntityManager = {
    create: (_entity, data) => ({ ...data }),
    persist: (entity) => {
      persisted.push(entity)
      return em
    },
    flush: async () => undefined,
    execute: async () => [{ id: 'map-1', updated_at: new Date() }],
    isInTransaction: () => true,
  }
  return { em, persisted }
}

describe('pinTenantDek', () => {
  const previousEnv = new Map<string, string | undefined>(ENV_NAMES.map((name) => [name, process.env[name]]))

  beforeEach(() => {
    jest.restoreAllMocks()
    for (const name of ENV_NAMES) delete process.env[name]
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterAll(() => {
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  function writeSource(answer: { key?: string | null; throws?: unknown }) {
    return jest.fn(async (tenantId: string): Promise<TenantDek | null> => {
      if (answer.throws !== undefined) throw answer.throws
      return answer.key ? dekFor(tenantId, answer.key) : null
    })
  }

  it('keeps sealing with the memoized write key after Vault starts failing behind a fallback key (A9)', async () => {
    const vaultKey = generateDek()
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'vault-token'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'pin-test-fallback-secret'
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { data: { key: vaultKey } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      .mockRejectedValue(new Error('[internal] vault unreachable'))
    const kms = createKmsService()
    const pin = pinTenantDek(kms, async (tenantId) => kms.getTenantDek(tenantId))

    expect((await pin.requireWriteDek(TENANT_ID))?.key).toBe(vaultKey)
    kms.invalidateDek?.(TENANT_ID)
    const unpinnedKey = (await kms.getTenantDek(TENANT_ID))?.key
    expect(unpinnedKey).toBeDefined()
    expect(unpinnedKey).not.toBe(vaultKey)
    const fetchCallsAfterOutage = fetchMock.mock.calls.length

    const { em, persisted } = createMockEntityManager()
    const invalidateMap = jest.fn(async () => undefined)
    await createCredentialsService(em as never, { invalidateMap, requireWriteDek: (tenantId) => pin.requireWriteDek(tenantId) }, { kms: pin })
      .save('test_oauth_grant__oauth_grant', { accessToken: 'secret-value' }, { tenantId: TENANT_ID, organizationId: 'org-1' })

    const envelope = persisted[0]?.credentials[ENVELOPE_KEY]
    expect(typeof envelope).toBe('string')
    expect(decryptWithAesGcm(String(envelope), vaultKey)).toBe(JSON.stringify({ accessToken: 'secret-value' }))
    expect((await pin.getTenantDek(TENANT_ID))?.key).toBe(vaultKey)
    expect(fetchMock.mock.calls.length).toBe(fetchCallsAfterOutage)
  })

  it('resolves the write key once, lazily, and answers every later request from the memo', async () => {
    const created = generateDek()
    const source = writeSource({ key: created })
    const pin = pinTenantDek(createStubKms({ existing: null }), source)

    expect(source).not.toHaveBeenCalled()
    const keys = await Promise.all([pin.requireWriteDek(TENANT_ID), pin.requireWriteDek(TENANT_ID)])

    expect(keys.map((dek) => dek?.key)).toEqual([created, created])
    expect((await pin.requireWriteDek(TENANT_ID))?.key).toBe(created)
    expect(source).toHaveBeenCalledTimes(1)
  })

  it('rethrows a failed write resolution with no further call to its source', async () => {
    const failure = new Error('[internal] no key')
    const source = writeSource({ throws: failure })
    const pin = pinTenantDek(createStubKms({ existing: null }), source)

    await expect(pin.requireWriteDek(TENANT_ID)).rejects.toBe(failure)
    await expect(pin.requireWriteDek(TENANT_ID)).rejects.toBe(failure)
    expect(source).toHaveBeenCalledTimes(1)
  })

  it('reads never resolve a write key and never create one on the wrapped KMS', async () => {
    const existing = generateDek()
    const kms = createStubKms({ existing, created: generateDek() })
    const source = writeSource({ key: generateDek() })
    const pin = pinTenantDek(kms, source)

    expect((await pin.getTenantDek(TENANT_ID))?.key).toBe(existing)
    expect((await pin.createTenantDek(TENANT_ID))?.key).toBe(existing)
    expect(source).not.toHaveBeenCalled()
    expect(kms.calls).toEqual({ getTenantDek: 1, createTenantDek: 0, invalidateDek: 0 })
  })

  it('resolves nothing while tenant data encryption is disabled', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const kms = createStubKms({ existing: generateDek() })
    const source = writeSource({ key: generateDek() })
    const pin = pinTenantDek(kms, source)

    await expect(pin.requireWriteDek(TENANT_ID)).resolves.toBeNull()
    await expect(pin.getTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(source).not.toHaveBeenCalled()
    expect(kms.calls.getTenantDek).toBe(0)
  })

  it('delegates isHealthy and invalidateDek to the wrapped KMS', () => {
    const kms = createStubKms({ existing: generateDek() })
    const pin = pinTenantDek(kms, writeSource({ key: null }))

    expect(pin.isHealthy()).toBe(true)
    pin.invalidateDek?.(TENANT_ID)
    expect(kms.calls.invalidateDek).toBe(1)
  })

  it('stays single-key behind the pin when the wrapped KMS has no read members', () => {
    const pin = pinTenantDek(createStubKms({ existing: generateDek() }), writeSource({ key: null }))

    expect('getTenantReadDeks' in pin).toBe(false)
    expect('getCachedTenantDek' in pin).toBe(false)
  })

  it('lists the wrapped read keys once per tenant, puts the write key first once the save path resolved it and forwards getCachedTenantDek', async () => {
    const vault = generateDek()
    const derived = generateDek()
    const getTenantReadDeks = jest.fn(async (tenantId: string) => [dekFor(tenantId, derived)])
    const getCachedTenantDek = jest.fn((_tenantId: string): TenantDek | null => null)
    const kms: KmsService = { ...createStubKms({ existing: derived }), getTenantReadDeks, getCachedTenantDek }
    const pin = pinTenantDek(kms, writeSource({ key: vault }))

    const beforeSave = await pin.getTenantReadDeks?.(TENANT_ID)
    expect(beforeSave?.map((entry) => entry.key)).toEqual([derived])
    expect(pin.getCachedTenantDek?.(TENANT_ID)).toBeNull()

    await pin.requireWriteDek(TENANT_ID)
    const afterSave = await pin.getTenantReadDeks?.(TENANT_ID)

    expect(afterSave?.map((entry) => entry.key)).toEqual([vault, derived])
    expect(getTenantReadDeks).toHaveBeenCalledTimes(1)
    expect(pin.getCachedTenantDek?.(TENANT_ID)).toBeNull()
    expect(getCachedTenantDek).toHaveBeenCalledWith(TENANT_ID)
  })

  describe('grant reads behind the pin', () => {
    const grantScope = { tenantId: TENANT_ID, organizationId: 'org-1' }
    const validate = (value: Record<string, unknown>) => value

    function storedGrantSealedWith(key: string) {
      const envelope = encryptWithAesGcm(JSON.stringify({ accessToken: 'at' }), key).value
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: 'grant-row', credentials: { [ENVELOPE_KEY]: envelope } })
    }

    it('keeps envelope_undecryptable for a grant sealed under another key on an env-key-only install', async () => {
      storedGrantSealedWith(generateDek())
      const pin = pinTenantDek(createStubKms({ existing: generateDek() }), async () => null)

      await expect(readCredentialRowLayered({} as never, 'grant__oauth_grant', grantScope, { kms: pin, validate }))
        .resolves.toEqual({ kind: 'envelope_undecryptable', rowId: 'grant-row' })
    })

    it('reports no_dek for a Vault-sealed grant during a Vault+fallback outage with no cached Vault key', async () => {
      const vault = generateDek()
      const derived = generateDek()
      storedGrantSealedWith(vault)
      const kms: KmsService = {
        ...createStubKms({ existing: derived }),
        getTenantReadDeks: async (tenantId: string) => [dekFor(tenantId, derived)],
        getCachedTenantDek: () => null,
      }
      const pin = pinTenantDek(kms, async () => { throw new Error('[internal] a read must not resolve a write key') })

      await expect(readCredentialRowLayered({} as never, 'grant__oauth_grant', grantScope, { kms: pin, validate }))
        .resolves.toEqual({ kind: 'no_dek', rowId: 'grant-row', reason: 'no-dek' })
    })

    it('opens a grant sealed with the derived key behind the pin while the Vault key is current', async () => {
      const vault = generateDek()
      const derived = generateDek()
      storedGrantSealedWith(derived)
      const kms: KmsService = {
        ...createStubKms({ existing: vault }),
        getTenantReadDeks: async (tenantId: string) => [dekFor(tenantId, vault), dekFor(tenantId, derived)],
        getCachedTenantDek: (tenantId: string) => dekFor(tenantId, vault),
      }
      const pin = pinTenantDek(kms, async () => { throw new Error('[internal] a read must not resolve a write key') })

      await expect(readCredentialRowLayered({} as never, 'grant__oauth_grant', grantScope, { kms: pin, validate }))
        .resolves.toEqual({ kind: 'ok', rowId: 'grant-row', value: { accessToken: 'at' } })
    })
  })
})
