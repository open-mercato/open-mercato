/** @jest-environment node */
import { decryptWithAesGcm, encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createKmsService, resetKmsServiceForTests, type KmsService, type TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  createCredentialsService,
  CredentialsEncryptionUnavailableError,
  readCredentialRowLayered,
  type CredentialsEncryptionService,
} from '../credentials-service'
import { pinTenantDek } from '../oauth/pin-tenant-dek'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn().mockResolvedValue([]),
  findOneWithDecryption: jest.fn(),
}))

const ENVELOPE_KEY = '__om_encrypted_credentials_blob_v1'
const WARM_TENANT = '22222222-2222-4222-8222-222222222222'
const COLD_TENANT = '33333333-3333-4333-8333-333333333333'
const ENV_NAMES = [
  'TENANT_DATA_ENCRYPTION',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
  'TENANT_DATA_ENCRYPTION_KEY',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'VAULT_RECOVERY_COOLDOWN_MS',
  'OM_ENCRYPTION_UNAVAILABLE_POLICY',
] as const

type PersistedRow = { credentials: Record<string, unknown> }

function createMockEntityManager() {
  const persisted: PersistedRow[] = []
  const em = {
    create: (_entity: unknown, data: PersistedRow) => ({ ...data }),
    persist: (entity: PersistedRow) => {
      persisted.push(entity)
      return em
    },
    flush: async () => undefined,
    execute: async () => [{ id: 'map-1', updated_at: new Date() }],
    isInTransaction: () => true,
  }
  return { em, persisted }
}

function vaultAnswering(keys: Record<string, string>) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    const tenantId = Object.keys(keys).find((id) => url.endsWith(`tenant_key_${id}`))
    if (tenantId) {
      return new Response(JSON.stringify({ data: { data: { key: keys[tenantId] } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({}), { status: 404 })
  })
}

function vaultDown() {
  return jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('[internal] vault unreachable'))
}

/**
 * One simulated request with a cold `KmsService` (empty key cache, closed breaker), as the default
 * runtime built per request before the process-wide KMS (#11821), so the case tests the service's
 * process-wide key maps without help from the KMS cache.
 */
function requestScopedService(): TenantDataEncryptionService {
  resetKmsServiceForTests()
  return new TenantDataEncryptionService({} as never, { kms: createKmsService(), defaultEncryptionMaps: [] })
}

function writerFrom(service: TenantDataEncryptionService): CredentialsEncryptionService & { invalidateMap: jest.Mock } {
  return { invalidateMap: jest.fn(async () => undefined), requireWriteDek: service.requireWriteDek.bind(service) }
}

function sealedEnvelope(persisted: PersistedRow[]): string {
  const envelope = persisted[0]?.credentials[ENVELOPE_KEY]
  expect(typeof envelope).toBe('string')
  return String(envelope)
}

describe('raw writers take their write key from the encryption service (D55, D56)', () => {
  const previousEnv = new Map<string, string | undefined>(ENV_NAMES.map((name) => [name, process.env[name]]))
  const scope = (tenantId: string) => ({ tenantId, organizationId: 'org-1' })

  beforeEach(() => {
    jest.restoreAllMocks()
    for (const name of ENV_NAMES) delete process.env[name]
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'vault-token'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = String(60 * 60 * 1000)
    const forget = new TenantDataEncryptionService({} as never, {
      kms: { isHealthy: () => false, getTenantDek: async () => null, createTenantDek: async () => null },
      defaultEncryptionMaps: [],
    })
    forget.invalidateDek(WARM_TENANT)
    forget.invalidateDek(COLD_TENANT)
  })

  afterAll(() => {
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  async function warmTheProcessWithTheVaultKey(vaultKey: string): Promise<void> {
    vaultAnswering({ [WARM_TENANT]: vaultKey })
    const { em } = createMockEntityManager()
    await createCredentialsService(em as never, writerFrom(requestScopedService()))
      .save('gateway_test', { apiKey: 'first' }, scope(WARM_TENANT))
    jest.restoreAllMocks()
  }

  it('seals a credentials save during a Vault outage with the key the process already holds, with a new KmsService per request', async () => {
    const vaultKey = generateDek()
    await warmTheProcessWithTheVaultKey(vaultKey)
    const fetchMock = vaultDown()

    const { em, persisted } = createMockEntityManager()
    await createCredentialsService(em as never, writerFrom(requestScopedService()))
      .save('gateway_test', { apiKey: 'during-outage' }, scope(WARM_TENANT))

    expect(decryptWithAesGcm(sealedEnvelope(persisted), vaultKey)).toBe(JSON.stringify({ apiKey: 'during-outage' }))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a credentials save during a Vault outage for a cold tenant with CredentialsEncryptionUnavailableError', async () => {
    vaultDown()
    const { em, persisted } = createMockEntityManager()

    const error = await createCredentialsService(em as never, writerFrom(requestScopedService()))
      .save('gateway_test', { apiKey: 'cold' }, scope(COLD_TENANT))
      .catch((err: unknown) => err)

    expect(error).toBeInstanceOf(CredentialsEncryptionUnavailableError)
    expect((error as CredentialsEncryptionUnavailableError).reason).toBe('no-dek')
    expect(persisted).toEqual([])
  })

  it('asks the service for a secret write key and never the KMS it is handed for reads', async () => {
    const dek = generateDek()
    const requireWriteDek = jest.fn(async (tenantId: string | null | undefined): Promise<TenantDek | null> =>
      tenantId ? { tenantId, key: dek, fetchedAt: Date.now() } : null)
    const readKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
    }
    const { em, persisted } = createMockEntityManager()

    await createCredentialsService(em as never, { invalidateMap: jest.fn(async () => undefined), requireWriteDek }, { kms: readKms })
      .save('gateway_test', { apiKey: 'via-service' }, scope(WARM_TENANT))

    expect(requireWriteDek).toHaveBeenCalledWith(WARM_TENANT, { secret: true })
    expect(readKms.getTenantDek).not.toHaveBeenCalled()
    expect(readKms.createTenantDek).not.toHaveBeenCalled()
    expect(decryptWithAesGcm(sealedEnvelope(persisted), dek)).toBe(JSON.stringify({ apiKey: 'via-service' }))
  })

  it.each([
    ['an EncryptionUnavailableError', new EncryptionUnavailableError({ retryAfterSeconds: 30 })],
    ['a KMS throw', new Error('[internal] kms exploded')],
  ])('maps %s from the service to CredentialsEncryptionUnavailableError (no-dek) instead of a 500', async (_label, failure) => {
    const { em, persisted } = createMockEntityManager()
    const requireWriteDek = jest.fn(async (): Promise<TenantDek | null> => { throw failure })

    const error = await createCredentialsService(em as never, { invalidateMap: jest.fn(async () => undefined), requireWriteDek })
      .save('gateway_test', { apiKey: 'x' }, scope(WARM_TENANT))
      .catch((err: unknown) => err)

    expect(error).toBeInstanceOf(CredentialsEncryptionUnavailableError)
    expect((error as CredentialsEncryptionUnavailableError).reason).toBe('no-dek')
    expect((error as Error).cause).toBe(failure)
    expect(persisted).toEqual([])
  })

  it('stores plaintext without asking the service while tenant data encryption is off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const requireWriteDek = jest.fn(async (): Promise<TenantDek | null> => null)
    const { em, persisted } = createMockEntityManager()

    await createCredentialsService(em as never, { invalidateMap: jest.fn(async () => undefined), requireWriteDek })
      .save('gateway_test', { apiKey: 'plain' }, scope(WARM_TENANT))

    expect(requireWriteDek).not.toHaveBeenCalled()
    expect(persisted[0]?.credentials).toEqual({ apiKey: 'plain' })
  })

  it('seals an OAuth grant save during a Vault outage through the pin write memo with the process key', async () => {
    const vaultKey = generateDek()
    await warmTheProcessWithTheVaultKey(vaultKey)
    const fetchMock = vaultDown()
    const service = requestScopedService()
    const writeDek = jest.fn((tenantId: string) => service.requireWriteDek(tenantId, { secret: true }))
    const pin = pinTenantDek(createKmsService(), writeDek)
    const { em, persisted } = createMockEntityManager()

    await createCredentialsService(em as never, {
      invalidateMap: jest.fn(async () => undefined),
      requireWriteDek: (tenantId) => pin.requireWriteDek(tenantId),
    }, { kms: pin }).save('test_oauth_grant__oauth_grant', { accessToken: 'at' }, scope(WARM_TENANT))
    await pin.requireWriteDek(WARM_TENANT)

    expect(decryptWithAesGcm(sealedEnvelope(persisted), vaultKey)).toBe(JSON.stringify({ accessToken: 'at' }))
    expect(writeDek).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads a derived-sealed grant during a Vault+fallback outage without resolving a write key', async () => {
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'derived-read-test-secret'
    vaultDown()
    const kms = createKmsService()
    const [derived] = await kms.getTenantReadDeks!(COLD_TENANT)
    expect(derived?.key).toBeDefined()
    const envelope = encryptWithAesGcm(JSON.stringify({ accessToken: 'at' }), derived!.key).value
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: 'grant-row', credentials: { [ENVELOPE_KEY]: envelope } })
    const writeDek = jest.fn(async (): Promise<TenantDek | null> => { throw new Error('[internal] must not resolve a write key') })
    const pin = pinTenantDek(kms, writeDek)

    const read = await readCredentialRowLayered({} as never, 'grant__oauth_grant', scope(COLD_TENANT), {
      kms: pin,
      validate: (value) => value,
    })

    expect(read).toEqual({ kind: 'ok', rowId: 'grant-row', value: { accessToken: 'at' } })
    expect(writeDek).not.toHaveBeenCalled()
  })
})
