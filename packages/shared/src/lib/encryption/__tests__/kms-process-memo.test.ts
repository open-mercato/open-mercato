import { encryptWithAesGcm } from '../aes'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import { registerEntityIds } from '../entityIds'
import { resetKmsDriverStateForTests } from '../kms-driver'
import { createKmsService, describeKmsMode, resetKmsServiceForTests, type KmsService } from '../kms'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const savedEnv = { ...process.env }
const originalFetch = globalThis.fetch
const entityId = 'test:kms_process_memo_entity'
const VAULT_TOKEN = 'kms-process-memo-token'
const FALLBACK_SECRET = 'kms-process-memo-fallback-secret'
const sealedKey = Buffer.alloc(32, 41).toString('base64')

type Profile = 'vault' | 'vault+env-fallback'

function configure(profile: Profile, overrides: Record<string, string> = {}) {
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  process.env.VAULT_ADDR = 'http://vault.test'
  process.env.VAULT_TOKEN = VAULT_TOKEN
  delete process.env.VAULT_TOKEN_FILE
  process.env.VAULT_REQUEST_TIMEOUT_MS = '50'
  process.env.VAULT_RECOVERY_COOLDOWN_MS = '60000'
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  delete process.env.OM_KMS_DRIVER
  delete process.env.VAULT_KV_PATH
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  if (profile === 'vault+env-fallback') process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = FALLBACK_SECRET
  Object.assign(process.env, overrides)
}

function installVault(state: { down: boolean }) {
  const fetchMock = jest.fn(async (input: string) => {
    if (state.down) throw new Error('[internal] vault unreachable')
    const url = String(input)
    const tenantId = url.slice(url.indexOf('tenant_key_') + 'tenant_key_'.length)
    return new Response(JSON.stringify({ data: { data: { key: Buffer.alloc(32, tenantId.length).toString('base64') } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  ;(globalThis as { fetch?: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function buildEm() {
  return {
    execute: jest.fn(async (_sql: string, params: readonly unknown[] = []) => [{
      entity_id: params[0],
      tenant_id: params[1],
      organization_id: null,
      fields_json: [{ field: 'secret' }],
    }]),
    find: jest.fn(async () => []),
    getComparator: () => undefined,
    getMetadata: () => undefined,
  }
}

function simulatedRequest(): TenantDataEncryptionService {
  return new TenantDataEncryptionService(buildEm() as never, { kms: createKmsService(), isolatedKeyCache: true })
}

beforeAll(() => {
  registerEntityIds({ test: { kms_process_memo_entity: entityId } })
})

beforeEach(async () => {
  process.env = { ...savedEnv }
  await resetKmsDriverStateForTests()
  resetKmsServiceForTests()
  TenantDataEncryptionService.resetProcessKeyCachesForTests()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  jest.restoreAllMocks()
})

afterAll(async () => {
  process.env = savedEnv
  await resetKmsDriverStateForTests()
  resetKmsServiceForTests()
})

describe('createKmsService() is one instance per process and configuration (#11821)', () => {
  it.each([
    ['Vault with a token file only', () => {
      configure('vault', { VAULT_TOKEN_FILE: '/run/secrets/test-vault-token' })
      delete process.env.VAULT_TOKEN
    }, 'vault'],
    ['Vault only', () => configure('vault'), 'vault'],
    ['Vault with the env fallback key', () => configure('vault+env-fallback'), 'vault+env-fallback'],
    ['env key only', () => {
      configure('vault+env-fallback')
      delete process.env.VAULT_ADDR
      delete process.env.VAULT_TOKEN
    }, 'env-key'],
    ['no key source', () => {
      configure('vault')
      delete process.env.VAULT_ADDR
      delete process.env.VAULT_TOKEN
    }, 'none'],
    ['encryption disabled', () => {
      configure('vault')
      process.env.TENANT_DATA_ENCRYPTION = 'no'
    }, 'disabled'],
  ])('returns the same instance on every call: %s', (_label, setUp, mode) => {
    setUp()
    const first = createKmsService()
    expect(createKmsService()).toBe(first)
    expect(createKmsService()).toBe(first)
    expect(describeKmsMode(first)).toBe(mode)
  })

  it.each([
    ['VAULT_ADDR', { VAULT_ADDR: 'http://other-vault.test' }],
    ['VAULT_TOKEN', { VAULT_TOKEN: 'another-token' }],
    ['VAULT_TOKEN_FILE', { VAULT_TOKEN_FILE: '/run/secrets/test-vault-token' }],
    ['VAULT_KV_PATH', { VAULT_KV_PATH: 'kv/data' }],
    ['VAULT_REQUEST_TIMEOUT_MS', { VAULT_REQUEST_TIMEOUT_MS: '75' }],
    ['VAULT_RECOVERY_COOLDOWN_MS', { VAULT_RECOVERY_COOLDOWN_MS: '5000' }],
    ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'another-fallback-secret' }],
    ['TENANT_DATA_ENCRYPTION_DEBUG', { TENANT_DATA_ENCRYPTION_DEBUG: 'yes' }],
    ['TENANT_DATA_ENCRYPTION', { TENANT_DATA_ENCRYPTION: 'no' }],
  ])('builds a new instance when %s changes, and keeps it for that configuration', (_label, change) => {
    configure('vault+env-fallback')
    const before = createKmsService()
    Object.assign(process.env, change)
    const after = createKmsService()
    expect(after).not.toBe(before)
    expect(createKmsService()).toBe(after)
  })

  it('builds a cold instance after resetKmsServiceForTests()', () => {
    configure('vault')
    const first = createKmsService()
    resetKmsServiceForTests()
    expect(createKmsService()).not.toBe(first)
  })

  it.each<[string, Profile]>([
    ['Vault only', 'vault'],
    ['Vault with the env fallback key', 'vault+env-fallback'],
  ])('builds a new instance after a caller closes the shared Vault client: %s', async (_label, profile) => {
    configure(profile)
    const fetchMock = installVault({ down: false })
    const first = createKmsService()
    const vault = profile === 'vault'
      ? first
      : (first as unknown as { primary: KmsService }).primary
    ;(vault as unknown as { close(): void }).close()
    const second = createKmsService()
    expect(second).not.toBe(first)
    expect(createKmsService()).toBe(second)
    expect((await second.resolveTenantWriteDek?.('tenant-after-close'))?.key).toEqual(expect.any(String))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps neither the Vault token nor the fallback secret in the memo', () => {
    configure('vault+env-fallback')
    createKmsService()
    const memo = (globalThis as Record<symbol, unknown>)[Symbol.for('@open-mercato/shared/kms-service')] as {
      entry?: { fingerprint: string }
    }
    expect(memo.entry?.fingerprint).toEqual(expect.any(String))
    expect(memo.entry?.fingerprint).not.toContain(VAULT_TOKEN)
    expect(memo.entry?.fingerprint).not.toContain(FALLBACK_SECRET)
  })
})

describe('a Vault outage across simulated requests in one process (#11821)', () => {
  it.each<[string, Profile]>([
    ['Vault with a token file only', () => {
      configure('vault', { VAULT_TOKEN_FILE: '/run/secrets/test-vault-token' })
      delete process.env.VAULT_TOKEN
    }, 'vault'],
    ['Vault only', 'vault'],
    ['Vault with the env fallback key', 'vault+env-fallback'],
  ])('sends no Vault request after the first failure until the cooldown ends: %s', async (_label, profile) => {
    configure(profile)
    let clock = Date.now()
    jest.spyOn(Date, 'now').mockImplementation(() => clock)
    const vault = { down: true }
    const fetchMock = installVault(vault)
    const sealed = encryptWithAesGcm('a secret', sealedKey).value

    await expect(simulatedRequest().decryptEntityPayload(entityId, { secret: sealed }, 'cold-tenant-0'))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    for (let request = 1; request <= 5; request += 1) {
      clock += 5_000
      await expect(simulatedRequest().decryptEntityPayload(entityId, { secret: sealed }, `cold-tenant-${request}`))
        .rejects.toBeInstanceOf(EncryptionUnavailableError)
      await expect(simulatedRequest().requireWriteDek(`cold-tenant-${request}`, { secret: true }))
        .rejects.toBeInstanceOf(EncryptionUnavailableError)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)

    clock += 60_000
    await expect(simulatedRequest().requireWriteDek('cold-tenant-after-cooldown', { secret: true }))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await expect(simulatedRequest().requireWriteDek('cold-tenant-after-probe', { secret: true }))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    vault.down = false
    clock += 60_000
    const recovered = await simulatedRequest().requireWriteDek('recovered-tenant', { secret: true })
    expect(recovered?.key).toEqual(expect.any(String))
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('shares one Vault read among concurrent cold lookups of one tenant from separate requests', async () => {
    configure('vault')
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchMock = jest.fn(async () => {
      await gate
      return new Response(JSON.stringify({ data: { data: { key: sealedKey } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    ;(globalThis as { fetch?: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
    const sealed = encryptWithAesGcm('a secret', sealedKey).value

    const reads = Array.from({ length: 6 }, () =>
      simulatedRequest().decryptEntityPayload(entityId, { secret: sealed }, 'one-cold-tenant'))
    await new Promise((resolve) => setImmediate(resolve))
    release()

    expect(await Promise.all(reads)).toEqual(Array(6).fill({ secret: 'a secret' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
