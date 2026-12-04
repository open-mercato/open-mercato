/** @jest-environment node */

import { decryptWithAesGcm, encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createKmsService, type KmsService, type TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import {
  defineKmsDriver,
  defineKmsDriverRegistration,
  prepareKmsDriver,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import {
  createCredentialsService,
  CredentialsEncryptionUnavailableError,
  inspectStoredCredentials,
  isCredentialsUndecryptableError,
  readCredentialRowLayered,
} from '../credentials-service'
import { pinTenantDek } from '../oauth/pin-tenant-dek'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }
const BLOB_KEY = '__om_encrypted_credentials_blob_v1'

function dek(key: string): TenantDek {
  return { tenantId: scope.tenantId, key, fetchedAt: Date.now() }
}

function seal(plaintext: string, key: string): string {
  const sealed = encryptWithAesGcm(plaintext, key).value
  if (!sealed) throw new Error('[internal] fixture encryption failed')
  return sealed
}

function sealedEnvelope(value: unknown, key: string): Record<string, unknown> {
  return { [BLOB_KEY]: seal(JSON.stringify(value), key) }
}

function sealedBothLayers(value: unknown, key: string): string {
  return seal(JSON.stringify(sealedEnvelope(value, key)), key)
}

type KmsDouble = KmsService & {
  getTenantDek: jest.Mock
  createTenantDek: jest.Mock
}

function singleKeyKms(key: string | null, options?: { throws?: boolean }): KmsDouble {
  return {
    isHealthy: () => true,
    getTenantDek: jest.fn(async () => {
      if (options?.throws) throw new Error('kms down')
      return key ? dek(key) : null
    }),
    createTenantDek: jest.fn(async () => (key ? dek(key) : null)),
  }
}

function vaultWithFallbackKms(options: {
  vault: string | null
  derived: string
  vaultReachable: boolean
}): KmsDouble & { getTenantReadDeks: jest.Mock; getCachedTenantDek: jest.Mock } {
  const vaultKey = options.vaultReachable ? options.vault : null
  return {
    isHealthy: () => true,
    getTenantDek: jest.fn(async () => dek(vaultKey ?? options.derived)),
    createTenantDek: jest.fn(async () => dek(vaultKey ?? options.derived)),
    getCachedTenantDek: jest.fn(() => (vaultKey ? dek(vaultKey) : null)),
    getTenantReadDeks: jest.fn(async () => [vaultKey ? dek(vaultKey) : null, dek(options.derived)].filter(
      (entry): entry is TenantDek => entry !== null,
    )),
  }
}

type MockEntityManager = {
  create: jest.Mock
  persist: (entity: Record<string, unknown>) => MockEntityManager
  flush: jest.Mock
  execute: jest.Mock
  isInTransaction: () => boolean
}

function createEm(): { em: MockEntityManager; persisted: Array<Record<string, unknown>> } {
  const persisted: Array<Record<string, unknown>> = []
  const em: MockEntityManager = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn((entity: Record<string, unknown>) => {
      persisted.push(entity)
      return em
    }),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async () => [{ id: 'map-1', updated_at: new Date() }]),
    isInTransaction: () => true,
  }
  return { em, persisted }
}

function storedRow(credentials: unknown) {
  mockFindOne.mockResolvedValue({ id: 'row-1', credentials } as never)
}

async function expectReason(promise: Promise<unknown>, reason: string) {
  await expect(promise).rejects.toBeInstanceOf(CredentialsEncryptionUnavailableError)
  await promise.catch((error: CredentialsEncryptionUnavailableError) => expect(error.reason).toBe(reason))
}

const validate = (value: Record<string, unknown>) => (typeof value.apiKey === 'string' ? value : null)

describe('credentials read keys (KMS-unavailable spec Phase 1)', () => {
  const previousToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    mockFind.mockResolvedValue([])
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterAll(() => {
    if (previousToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousToggle
  })

  it('getRaw opens a blob sealed with the derived key while the Vault key is current', async () => {
    const vault = generateDek()
    const derived = generateDek()
    const kms = vaultWithFallbackKms({ vault, derived, vaultReachable: true })
    storedRow(sealedEnvelope({ apiKey: 'outage-sealed' }, derived))
    const { em } = createEm()

    await expect(createCredentialsService(em as never, null, { kms }).getRaw('gateway_test', scope))
      .resolves.toEqual({ apiKey: 'outage-sealed' })
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('saveField on a derived-sealed blob keeps the other fields and re-seals under the write key', async () => {
    const vault = generateDek()
    const derived = generateDek()
    const kms = vaultWithFallbackKms({ vault, derived, vaultReachable: true })
    storedRow(sealedEnvelope({ apiKey: 'outage-sealed', region: 'eu' }, derived))
    const { em, persisted } = createEm()

    await createCredentialsService(em as never, { invalidateMap: jest.fn(async () => undefined) }, { kms }).saveField('gateway_test', 'apiKey', 'rotated', scope)

    const saved = persisted[0]?.credentials as Record<string, string>
    expect(decryptWithAesGcm(saved[BLOB_KEY], derived)).toBeNull()
    expect(JSON.parse(decryptWithAesGcm(saved[BLOB_KEY], vault) ?? '{}')).toEqual({ apiKey: 'rotated', region: 'eu' })
  })

  it('a blob no read key opens with the Vault key in hand is undecryptable for getRaw and saveField, and nothing is written', async () => {
    const kms = vaultWithFallbackKms({ vault: generateDek(), derived: generateDek(), vaultReachable: true })
    storedRow(sealedEnvelope({ apiKey: 'other-key' }, generateDek()))
    const { em, persisted } = createEm()
    const service = createCredentialsService(em as never, null, { kms })

    await expectReason(service.getRaw('gateway_test', scope), 'undecryptable')
    await expectReason(service.saveField('gateway_test', 'apiKey', 'x', scope), 'undecryptable')
    expect(persisted).toHaveLength(0)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    ['only the inner envelope', (vault: string) => sealedEnvelope({ apiKey: 'vault-sealed' }, vault)],
    ['both layers', (vault: string) => sealedBothLayers({ apiKey: 'vault-sealed' }, vault)],
  ])('a Vault-sealed blob during a Vault+fallback outage with no cached Vault key is no-dek (%s)', async (_label, seal) => {
    const vault = generateDek()
    const kms = vaultWithFallbackKms({ vault, derived: generateDek(), vaultReachable: false })
    storedRow(seal(vault))
    const { em, persisted } = createEm()
    const service = createCredentialsService(em as never, null, { kms })

    await expectReason(service.getRaw('gateway_test', scope), 'no-dek')
    await expectReason(service.saveField('gateway_test', 'apiKey', 'x', scope), 'no-dek')
    expect(persisted).toHaveLength(0)
  })

  it('a tenant without a Vault key on a healthy Vault+fallback install gets no-dek for a blob no read key opens (D20)', async () => {
    const kms = vaultWithFallbackKms({ vault: null, derived: generateDek(), vaultReachable: true })
    storedRow(sealedEnvelope({ apiKey: 'x' }, generateDek()))

    await expectReason(createCredentialsService(createEm().em as never, null, { kms }).getRaw('gateway_test', scope), 'no-dek')
  })

  it('an empty read-key list under a single-key KMS is no-dek', async () => {
    storedRow(sealedEnvelope({ apiKey: 'x' }, generateDek()))
    const kms = singleKeyKms(null)

    await expectReason(createCredentialsService(createEm().em as never, null, { kms }).getRaw('gateway_test', scope), 'no-dek')
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('a throwing key lookup is no-dek from getRaw and the no_dek kind from readCredentialRowLayered', async () => {
    storedRow(sealedEnvelope({ apiKey: 'x' }, generateDek()))
    const kms = singleKeyKms(generateDek(), { throws: true })

    await expectReason(createCredentialsService(createEm().em as never, null, { kms }).getRaw('gateway_test', scope), 'no-dek')
    await expect(readCredentialRowLayered({} as never, 'gateway_test', scope, { kms, validate }))
      .resolves.toEqual({ kind: 'no_dek', rowId: 'row-1', reason: 'no-dek' })
  })

  it('with the toggle off a sealed value at either layer is sealed-while-disabled, never no-dek', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const key = generateDek()
    const kms = singleKeyKms(null)
    const service = createCredentialsService(createEm().em as never, null, { kms })

    storedRow(sealedEnvelope({ apiKey: 'x' }, key))
    await expectReason(service.getRaw('gateway_test', scope), 'sealed-while-disabled')
    storedRow(sealedBothLayers({ apiKey: 'x' }, key))
    await expectReason(service.getRaw('gateway_test', scope), 'sealed-while-disabled')
    await expect(readCredentialRowLayered({} as never, 'gateway_test', scope, { kms, validate }))
      .resolves.toEqual({ kind: 'no_dek', rowId: 'row-1', reason: 'sealed-while-disabled' })
    expect(kms.getTenantDek).not.toHaveBeenCalled()
  })

  it('an env-key-only install whose key changed gets undecryptable for a row sealed at both layers (D24)', async () => {
    storedRow(sealedBothLayers({ apiKey: 'old-key' }, generateDek()))
    const kms = singleKeyKms(generateDek())

    await expectReason(createCredentialsService(createEm().em as never, null, { kms }).getRaw('gateway_test', scope), 'undecryptable')
    await expect(readCredentialRowLayered({} as never, 'gateway_test', scope, { kms, validate }))
      .resolves.toEqual({ kind: 'envelope_undecryptable', rowId: 'row-1' })
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('reads an outer layer the ORM left sealed when a read key opens it', async () => {
    const key = generateDek()
    storedRow(sealedBothLayers({ apiKey: 'readable' }, key))

    await expect(createCredentialsService(createEm().em as never, null, { kms: singleKeyKms(key) }).getRaw('gateway_test', scope))
      .resolves.toEqual({ apiKey: 'readable' })
  })

  it('treats a blob that decrypts but does not parse like one that does not open', async () => {
    const key = generateDek()
    storedRow({ [BLOB_KEY]: seal('not-json', key) })

    await expectReason(createCredentialsService(createEm().em as never, null, { kms: singleKeyKms(key) }).getRaw('gateway_test', scope), 'undecryptable')
  })

  it('the read path never provisions a key', async () => {
    const kms = singleKeyKms(null)
    storedRow(sealedEnvelope({ apiKey: 'x' }, generateDek()))
    const service = createCredentialsService(createEm().em as never, null, { kms })

    await service.getRaw('gateway_test', scope).catch(() => undefined)
    await readCredentialRowLayered({} as never, 'gateway_test', scope, { kms, validate })
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('readCredentialRowLayered opens a derived-sealed OAuth grant and keeps field_ciphertext and no_dek for an outage', async () => {
    const vault = generateDek()
    const derived = generateDek()

    storedRow(sealedEnvelope({ apiKey: 'derived-grant' }, derived))
    await expect(readCredentialRowLayered({} as never, 'grant', scope, {
      kms: vaultWithFallbackKms({ vault, derived, vaultReachable: true }),
      validate,
    })).resolves.toEqual({ kind: 'ok', rowId: 'row-1', value: { apiKey: 'derived-grant' } })

    const outage = vaultWithFallbackKms({ vault, derived, vaultReachable: false })
    storedRow(sealedBothLayers({ apiKey: 'vault-grant' }, vault))
    await expect(readCredentialRowLayered({} as never, 'grant', scope, { kms: outage, validate }))
      .resolves.toEqual({ kind: 'field_ciphertext', rowId: 'row-1' })
    storedRow(sealedEnvelope({ apiKey: 'vault-grant' }, vault))
    await expect(readCredentialRowLayered({} as never, 'grant', scope, { kms: outage, validate }))
      .resolves.toEqual({ kind: 'no_dek', rowId: 'row-1', reason: 'no-dek' })
  })
})

describe('credentials under an explicit KMS driver with read keys and no key cache (credentials rule 6)', () => {
  const driverId = 'example/read-keys'
  const savedEnv = { ...process.env }

  beforeEach(async () => {
    jest.clearAllMocks()
    mockFind.mockResolvedValue([])
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.OM_KMS_DRIVER = driverId
    await resetKmsDriverStateForTests()
  })

  afterAll(async () => {
    process.env = savedEnv
    await resetKmsDriverStateForTests()
  })

  async function selectDriver(getTenantReadDeks: () => Promise<TenantDek[]>): Promise<KmsService> {
    const current = dek(generateDek())
    setKmsDriverRegistrations([
      defineKmsDriverRegistration({
        packageMetadata: {
          name: '@example/kms-driver',
          version: '1.0.0',
          openMercato: { kmsDriver: { contractVersion: 1, id: driverId, edition: 'oss' } },
        },
        load: async () => defineKmsDriver({
          contractVersion: 1,
          id: driverId,
          edition: 'oss',
          settingsSchema: { safeParse: () => ({ success: true as const, data: {} }) },
          create: async () => ({
            service: {
              isHealthy: () => true,
              getTenantDek: async () => current,
              createTenantDek: async () => current,
              getTenantReadDeks,
            },
            probe: async () => undefined,
            close: async () => undefined,
          }),
        }),
        settings: () => ({}),
      }),
    ])
    await prepareKmsDriver()
    return createKmsService()
  }

  const wrappers: Array<[string, (kms: KmsService) => KmsService]> = [
    ['the driver host', (kms) => kms],
    ['the OAuth pin wrapper', (kms) => pinTenantDek(kms)],
  ]

  it.each(wrappers)('a blob no listed key opens is undecryptable through %s', async (_label, wrap) => {
    const kms = wrap(await selectDriver(async () => [dek(generateDek())]))
    storedRow(sealedEnvelope({ apiKey: 'x' }, generateDek()))

    await expectReason(createCredentialsService(createEm().em as never, null, { kms }).getRaw('gateway_test', scope), 'undecryptable')
    await expect(readCredentialRowLayered({} as never, 'gateway_test', scope, { kms, validate }))
      .resolves.toEqual({ kind: 'envelope_undecryptable', rowId: 'row-1' })
    storedRow(sealedBothLayers({ apiKey: 'x' }, generateDek()))
    await expect(readCredentialRowLayered({} as never, 'gateway_test', scope, { kms, validate }))
      .resolves.toEqual({ kind: 'envelope_undecryptable', rowId: 'row-1' })
  })

  it('an empty listing from the driver stays no-dek', async () => {
    const kms = await selectDriver(async () => [])
    storedRow(sealedEnvelope({ apiKey: 'x' }, generateDek()))

    expect(kms.readKeyListingIsComplete).toBe(true)
    await expectReason(createCredentialsService(createEm().em as never, null, { kms }).getRaw('gateway_test', scope), 'no-dek')
  })

  it.each(wrappers)('a throwing listing stays no-dek through %s', async (_label, wrap) => {
    const kms = wrap(await selectDriver(async () => {
      throw new Error('[internal] key store down')
    }))
    storedRow(sealedEnvelope({ apiKey: 'x' }, generateDek()))

    await expectReason(createCredentialsService(createEm().em as never, null, { kms }).getRaw('gateway_test', scope), 'no-dek')
    await expect(readCredentialRowLayered({} as never, 'gateway_test', scope, { kms, validate }))
      .resolves.toEqual({ kind: 'no_dek', rowId: 'row-1', reason: 'no-dek' })
  })
})

describe('inspectStoredCredentials', () => {
  it('reports absent, readable and undecryptable, and rethrows every other error', async () => {
    const service = { getRaw: jest.fn(), resolve: jest.fn() }

    service.getRaw.mockResolvedValueOnce(null)
    await expect(inspectStoredCredentials(service, 'gateway_test', scope, { via: 'getRaw' }))
      .resolves.toEqual({ state: 'absent' })

    service.getRaw.mockResolvedValueOnce({})
    await expect(inspectStoredCredentials(service, 'gateway_test', scope, { via: 'getRaw' }))
      .resolves.toEqual({ state: 'readable', credentials: {} })

    service.resolve.mockRejectedValueOnce(new CredentialsEncryptionUnavailableError(scope.tenantId, 'undecryptable'))
    await expect(inspectStoredCredentials(service, 'gateway_test', scope, { via: 'resolve' }))
      .resolves.toEqual({ state: 'undecryptable' })

    const noDek = new CredentialsEncryptionUnavailableError(scope.tenantId, 'no-dek')
    service.getRaw.mockRejectedValueOnce(noDek)
    await expect(inspectStoredCredentials(service, 'gateway_test', scope, { via: 'getRaw' })).rejects.toBe(noDek)
    expect(service.resolve).toHaveBeenCalledTimes(1)
    expect(service.getRaw).toHaveBeenCalledTimes(3)
  })

  it('exposes isCredentialsUndecryptableError for the undecryptable reason only', () => {
    expect(isCredentialsUndecryptableError(new CredentialsEncryptionUnavailableError('t', 'undecryptable'))).toBe(true)
    expect(isCredentialsUndecryptableError(new CredentialsEncryptionUnavailableError('t', 'no-dek'))).toBe(false)
    expect(isCredentialsUndecryptableError(new Error('x'))).toBe(false)
  })
})
