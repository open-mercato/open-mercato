/** @jest-environment node */

import {
  STORAGE_DRIVER_CONTRACT_VERSION,
  StorageDriverError,
  defineStorageDriver,
  defineStorageProviderRegistration,
  findForbiddenStorageConfigSecretKeys,
  isStorageDriverError,
  readStorageProviderManifest,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
  scrubStorageSecrets,
  setStorageProviderManifestLoader,
  validateRetiredStorageProviderKeys,
  validateStorageDriverPackageMetadata,
  validateStorageProviderRegistrations,
  type StorageDriverDefinition,
} from '../storage-driver'

function makePackageMetadata(overrides: Record<string, unknown> = {}) {
  return {
    name: '@open-mercato/storage-provider-local',
    version: '0.11.0',
    openMercato: {
      storageDriver: {
        contractVersion: 1,
        id: 'open-mercato/local',
        driverKey: 'local',
        mode: 'local',
        edition: 'oss',
        labelKey: 'attachments.storageProviders.local.label',
        defaultLabel: 'Local filesystem',
        credentialModes: ['none'],
        capabilities: {
          streamingUpload: true,
          streamingDownload: true,
          conditionalCreateOnly: true,
          signedUrls: false,
          listObjects: true,
          pendingUploadCleanup: true,
        },
        ...overrides,
      },
    },
  }
}

describe('storage-driver contract', () => {
  beforeEach(() => {
    resetStorageProviderManifestForTests()
  })

  it('validates valid first-party package metadata', () => {
    const validated = validateStorageDriverPackageMetadata(makePackageMetadata())
    expect(validated.packageName).toBe('@open-mercato/storage-provider-local')
    expect(validated.driver.contractVersion).toBe(STORAGE_DRIVER_CONTRACT_VERSION)
    expect(validated.driver.id).toBe('open-mercato/local')
    expect(validated.driver.driverKey).toBe('local')
    expect(validated.driver.edition).toBe('oss')
  })

  it('rejects third-party packages claiming reserved open-mercato/* namespace', () => {
    const badPkg = {
      ...makePackageMetadata(),
      name: 'acme-custom-storage',
    }
    expect(() => validateStorageDriverPackageMetadata(badPkg)).toThrow(StorageDriverError)
    try {
      validateStorageDriverPackageMetadata(badPkg)
    } catch (err) {
      expect(isStorageDriverError(err)).toBe(true)
      expect((err as StorageDriverError).code).toBe('incompatible_driver')
    }
  })

  it('rejects reserved driverKey legacyPublic', () => {
    expect(() => validateStorageDriverPackageMetadata(makePackageMetadata({ driverKey: 'legacyPublic' }))).toThrow(
      StorageDriverError,
    )
  })

  it('rejects secret-bearing keys declared in configFields', () => {
    expect(() =>
      validateStorageDriverPackageMetadata(
        makePackageMetadata({
          configFields: [
            {
              key: 'secretAccessKey',
              type: 'text',
              labelKey: 'x',
              defaultLabel: 'Secret',
            },
          ],
        }),
      ),
    ).toThrow(StorageDriverError)
  })

  it('detects duplicate id and duplicate driverKey across registrations', () => {
    const load = async () => ({} as StorageDriverDefinition)
    const regA = defineStorageProviderRegistration({
      packageMetadata: makePackageMetadata(),
      load,
    })
    const regDupKey = defineStorageProviderRegistration({
      packageMetadata: makePackageMetadata({ id: 'open-mercato/local-alt', driverKey: 'local' }),
      load,
    })
    expect(() => validateStorageProviderRegistrations([regA, regDupKey])).toThrow(/Duplicate/)

    const regDupId = defineStorageProviderRegistration({
      packageMetadata: makePackageMetadata({ id: 'open-mercato/local', driverKey: 'local-2' }),
      load,
    })
    expect(() => validateStorageProviderRegistrations([regA, regDupId])).toThrow(/Duplicate/)
  })

  it('validates retiredStorageProviderKeys and rejects collisions with built-ins or active keys', () => {
    const load = async () => ({} as StorageDriverDefinition)
    const regR2 = defineStorageProviderRegistration({
      packageMetadata: makePackageMetadata({
        id: 'open-mercato/cloudflare-r2',
        driverKey: 'cloudflare-r2',
        mode: 'remote',
        edition: 'enterprise',
      }),
      load,
    })

    expect(validateRetiredStorageProviderKeys(['acme-old-store', 'acme/old-store'], [regR2])).toEqual([
      'acme-old-store',
      'acme/old-store',
    ])
    expect(() => validateRetiredStorageProviderKeys(['local'], [regR2])).toThrow(StorageDriverError)
    expect(() => validateRetiredStorageProviderKeys(['legacyPublic'], [regR2])).toThrow(StorageDriverError)
    expect(() => validateRetiredStorageProviderKeys(['cloudflare-r2'], [regR2])).toThrow(StorageDriverError)
    expect(() => validateRetiredStorageProviderKeys(['open-mercato/cloudflare-r2'], [regR2])).toThrow(
      StorageDriverError,
    )
    expect(() => validateRetiredStorageProviderKeys(['INVALID KEY!'], [regR2])).toThrow(StorageDriverError)
  })

  it('scrubs URL userinfo, SAS/SigV4 params, Azure connection string tokens, and PEM private keys', () => {
    const raw = [
      'Failed PUT https://admin:p@ssword123@acct.blob.core.windows.net/c/b?sv=2023-01-01&sig=SUPER_SECRET_SIG&X-Amz-Signature=AMZ_SIG',
      'DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=AZURE_ACCOUNT_KEY_SECRET;EndpointSuffix=core.windows.net',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----',
    ].join(' | ')

    const scrubbed = scrubStorageSecrets(raw)
    expect(scrubbed).not.toContain('p@ssword123')
    expect(scrubbed).not.toContain('SUPER_SECRET_SIG')
    expect(scrubbed).not.toContain('AMZ_SIG')
    expect(scrubbed).not.toContain('AZURE_ACCOUNT_KEY_SECRET')
    expect(scrubbed).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw')
    expect(scrubbed).toContain('[redacted-private-key]')

    const err = new StorageDriverError('upload_failed', raw, { cause: new Error(raw) })
    expect(isStorageDriverError(err)).toBe(true)
    expect(err.message).not.toContain('SUPER_SECRET_SIG')
    expect((err.cause as Error).message).not.toContain('AZURE_ACCOUNT_KEY_SECRET')
  })

  it('scrubs multiple PEM private key variants in linear time without backtracking on unclosed headers', () => {
    const multi = [
      'first=-----BEGIN RSA PRIVATE KEY-----\nSECRET_1\n-----END RSA PRIVATE KEY-----',
      'mid=-----BEGIN PRIVATE KEY-----\nBODY-----END CERTIFICATE-----\nSECRET_2\n-----END PRIVATE KEY-----',
      'keep=-----BEGIN CERTIFICATE-----\nPUBLIC_CERT\n-----END CERTIFICATE-----',
    ].join(' ')
    const scrubbed = scrubStorageSecrets(multi)
    expect(scrubbed).toContain('first=[redacted-private-key]')
    expect(scrubbed).toContain('mid=[redacted-private-key]')
    expect(scrubbed).not.toContain('SECRET_1')
    expect(scrubbed).not.toContain('SECRET_2')
    expect(scrubbed).toContain('PUBLIC_CERT')

    const adversarial = '-----BEGIN PRIVATE KEY-----'.repeat(10_000)
    const startedAt = Date.now()
    expect(scrubStorageSecrets(adversarial)).toBe(adversarial)
    expect(Date.now() - startedAt).toBeLessThan(200)
  })

  it('detects forbidden secret keys recursively in config objects', () => {
    expect(
      findForbiddenStorageConfigSecretKeys({
        bucket: 'safe',
        secretAccessKey: 'nope',
        nested: { connection_string: 'nope2', clientSecret: 'nope3' },
      }),
    ).toEqual(['secretAccessKey', 'nested.connection_string', 'nested.clientSecret'])
    expect(findForbiddenStorageConfigSecretKeys({ bucket: 'ok', pathPrefix: 'exports' })).toEqual([])
  })

  it('caches manifest loader result on globalThis Symbol registry', async () => {
    const load = async () => ({} as StorageDriverDefinition)
    const reg = defineStorageProviderRegistration({
      packageMetadata: makePackageMetadata(),
      load,
    })
    const manifestLoader = jest.fn(async () => ({
      storageProviders: [reg],
      retiredStorageProviderKeys: ['retired-cloud'],
    }))
    setStorageProviderManifestLoader(manifestLoader)

    const first = await readStorageProviderManifest()
    const second = await readStorageProviderManifest()
    expect(manifestLoader).toHaveBeenCalledTimes(1)
    expect(first.storageProviders).toHaveLength(1)
    expect(second.retiredStorageProviderKeys).toEqual(['retired-cloud'])

    registerStorageProviderManifest([reg], ['other-retired'])
    const third = await readStorageProviderManifest()
    expect(third.retiredStorageProviderKeys).toEqual(['other-retired'])
  })

  it('validates defineStorageDriver contract fields', () => {
    const def = defineStorageDriver({
      contractVersion: 1,
      id: 'acme/test',
      driverKey: 'acme-test',
      mode: 'remote',
      edition: 'oss',
      capabilities: {
        streamingUpload: false,
        streamingDownload: false,
        conditionalCreateOnly: true,
        signedUrls: false,
        listObjects: false,
        pendingUploadCleanup: false,
      },
      settingsSchema: { safeParse: (v) => ({ success: true, data: v }) },
      configSchema: { safeParse: (v) => ({ success: true, data: v as Record<string, unknown> }) },
      validateConfig: () => true,
      create: () => ({} as never),
    })
    expect(def.driverKey).toBe('acme-test')
  })
})
