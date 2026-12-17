import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  BackupStorageDriverError,
  defineBackupStorageDriver,
  defineBackupStorageProviderRegistration,
  readBackupStorageProviderManifest,
  resetBackupStorageProviderManifestForTests,
  scrubBackupStorageSecrets,
  setBackupStorageProviderManifestLoader,
  validateBackupStorageProviderRegistrations,
} from '../storage-driver'

describe('backup storage driver OSS contract', () => {
  afterEach(() => {
    resetBackupStorageProviderManifestForTests()
  })

  it('scrubs URL userinfo, SAS signatures, and Azure connection-string secrets', () => {
    const raw =
      'DefaultEndpointsProtocol=https;AccountName=prod;AccountKey=SUPER_SECRET_KEY==;EndpointSuffix=core.windows.net ' +
      'https://user:pass@bucket.example.com/path?sv=2024&sig=TOPSECRET123&X-Amz-Security-Token=TOK999'
    const scrubbed = scrubBackupStorageSecrets(raw)
    expect(scrubbed).not.toContain('SUPER_SECRET_KEY')
    expect(scrubbed).not.toContain('user:pass')
    expect(scrubbed).not.toContain('TOPSECRET123')
    expect(scrubbed).not.toContain('TOK999')
    expect(scrubbed).toContain('AccountName=prod')
    expect(scrubbed).toContain('[redacted]')

    const err = new BackupStorageDriverError('upload_failed', raw)
    expect(err.message).toBe(scrubbed)
    expect(err.code).toBe('upload_failed')
  })

  it('enforces @open-mercato/ scope for reserved open-mercato/* driver IDs', () => {
    expect(() =>
      defineBackupStorageProviderRegistration({
        packageMetadata: {
          name: 'evil-third-party-driver',
          openMercato: {
            backupStorageDriver: {
              contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
              id: 'open-mercato/gcs',
              kind: 'gcs',
              mode: 'remote',
              edition: 'enterprise',
            },
          },
        },
        load: async () => {
          throw new Error('should not load')
        },
        settings: () => ({}),
      }),
    ).toThrow(/Reserved driver namespace/)
  })

  it('defines and caches valid registrations via manifest loader without loading driver module', async () => {
    const loadSpy = jest.fn()
    const reg = defineBackupStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-backup-storage-cloudflare-r2',
        openMercato: {
          backupStorageDriver: {
            contractVersion: 1,
            id: 'open-mercato/cloudflare-r2',
            kind: 'cloudflare-r2',
            mode: 'remote',
            edition: 'enterprise',
            requiredEnv: [
              { envVar: 'OM_BACKUP_R2_BUCKET', defaultHint: 'Target R2 bucket' },
            ],
          },
        },
      },
      load: loadSpy,
      settings: (env) => ({ bucket: env?.OM_BACKUP_R2_BUCKET }),
    })

    expect(reg.id).toBe('open-mercato/cloudflare-r2')
    expect(reg.requiredEnv).toEqual([{ envVar: 'OM_BACKUP_R2_BUCKET', defaultHint: 'Target R2 bucket' }])

    setBackupStorageProviderManifestLoader(async () => ({
      backupStorageProviders: [reg],
    }))

    const first = await readBackupStorageProviderManifest()
    expect(first).toHaveLength(1)
    expect(loadSpy).not.toHaveBeenCalled()

    // Duplicate IDs rejected
    expect(() => validateBackupStorageProviderRegistrations([reg, reg])).toThrow(/Duplicate/)
  })

  it('validates defineBackupStorageDriver invariants', () => {
    const driver = defineBackupStorageDriver({
      contractVersion: 1,
      id: 'acme/custom-s3',
      kind: 'custom',
      mode: 'remote',
      edition: 'oss',
      settingsSchema: { safeParse: (v) => ({ success: true, data: v }) },
      create: () => {
        throw new Error('noop')
      },
    })
    expect(driver.id).toBe('acme/custom-s3')
  })

  it('sanitizes cause objects, @-in-password URLs, and bare SAS tokens in BackupStorageDriverError', () => {
    const rawSdkErr = Object.assign(
      new Error('Failed for https://user:p@ssword@host/path and sig=BARE_SAS_SECRET&sv=2022'),
      { request: { headers: { authorization: 'Bearer raw' } } },
    )
    const wrapped = new BackupStorageDriverError('auth_failed', 'Auth failed', { cause: rawSdkErr })
    const cause = (wrapped as { cause?: Record<string, unknown> }).cause
    expect(cause).toBeInstanceOf(Error)
    expect(String((cause as Error).message)).not.toContain('p@ssword')
    expect(String((cause as Error).message)).not.toContain('BARE_SAS_SECRET')
    expect(cause?.request).toBeUndefined()
  })
})
