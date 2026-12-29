/** @jest-environment node */

import {
  defineStorageDriver,
  defineStorageProviderRegistration,
  isStorageDriverError,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
  type StorageDriverError,
  type StorageDriverInstance,
} from '../storage-driver'
import {
  getStorageProviderCatalog,
  isContainerAllowedForOperatorCredentials,
  isEndpointAllowedForOperatorCredentials,
  readAllowedStorageContainers,
  readDefaultStorageBucket,
  readDefaultStorageContainer,
  registerLegacyStorageDriver,
  registerStorageCredentialEnhancer,
  resetStorageHostForTests,
  resolvePreloadedStorageProviderSync,
  resolveStorageProvider,
  validatePartitionProviderConfig,
} from '../storage-host'
import { registerTelemetryErrorReporter } from '../../telemetry/runtime'

function makeDummyInstance(key: string, providerId: string): StorageDriverInstance {
  return {
    key,
    providerId,
    capabilities: {
      streamingUpload: true,
      streamingDownload: true,
      conditionalCreateOnly: true,
      signedUrls: true,
      listObjects: true,
      pendingUploadCleanup: true,
    },
    prepareStoragePath: ({ orgId, tenantId, fileName }) => `org_${orgId}/tenant_${tenantId}/${fileName}`,
    store: async ({ storagePath, fileName }) => ({ storagePath: storagePath ?? fileName }),
    read: async () => ({ buffer: Buffer.from('ok') }),
    delete: async () => undefined,
    deleteStrict: async () => undefined,
    toLocalPath: async () => ({ filePath: '/tmp/dummy', cleanup: async () => undefined }),
  }
}

describe('storage-host', () => {
  beforeEach(() => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
  })

  it('fails closed with edition_unavailable BEFORE calling load(), settings(), or create() when Enterprise is disabled', async () => {
    const loadSpy = jest.fn()
    const settingsSpy = jest.fn(() => ({ bucket: 'ent-bucket' }))
    const reg = defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-storage-cloudflare-r2',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/cloudflare-r2',
            driverKey: 'cloudflare-r2',
            mode: 'remote',
            edition: 'enterprise',
            labelKey: 'attachments.storageProviders.cloudflareR2.label',
            defaultLabel: 'Cloudflare R2',
            credentialModes: ['env'],
            configFields: [
              { key: 'bucket', type: 'text', labelKey: 'b', defaultLabel: 'Bucket' },
              {
                key: 'credentialsEnvPrefix',
                type: 'text',
                superAdminOrAllowlistedOnly: true,
                labelKey: 'p',
                defaultLabel: 'Prefix',
              },
            ],
            requiredEnv: [{ envVar: 'OM_STORAGE_R2_ACCOUNT_ID', defaultHint: 'Account ID' }],
          },
        },
      },
      load: loadSpy,
      settings: settingsSpy,
    })

    registerStorageProviderManifest([reg])

    const env = { OM_ENABLE_ENTERPRISE_MODULES: 'false', OM_ATTACHMENT_STORAGE_POLICY: 'legacy' }
    await expect(resolveStorageProvider('cloudflare-r2', { env })).rejects.toMatchObject({
      code: 'edition_unavailable',
    })
    expect(loadSpy).not.toHaveBeenCalled()
    expect(settingsSpy).not.toHaveBeenCalled()

    // Catalog reports enterprise_required with empty configFields
    const catalog = getStorageProviderCatalog(env)
    const r2 = catalog.find((entry) => entry.driverKey === 'cloudflare-r2')
    expect(r2).toBeDefined()
    expect(r2?.status).toBe('enterprise_required')
    expect(r2?.configFields).toEqual([])
    expect(r2?.missingEnv.some((m) => m.envVar === 'OM_ENABLE_ENTERPRISE_MODULES')).toBe(true)

    // Static disabled S3 is projected when OM_ENABLE_STORAGE_S3 is unset
    const s3 = catalog.find((entry) => entry.driverKey === 's3')
    expect(s3?.status).toBe('disabled')
    expect(s3?.configFields).toEqual([])
  })

  it('enforces superAdminOrAllowlistedOnly on Enterprise credentialsEnvPrefix', async () => {
    const createSpy = jest.fn(() => makeDummyInstance('cloudflare-r2', 'open-mercato/cloudflare-r2'))
    const def = defineStorageDriver({
      contractVersion: 1,
      id: 'open-mercato/cloudflare-r2',
      driverKey: 'cloudflare-r2',
      mode: 'remote',
      edition: 'enterprise',
      capabilities: {
        streamingUpload: true,
        streamingDownload: true,
        conditionalCreateOnly: true,
        signedUrls: true,
        listObjects: true,
        pendingUploadCleanup: true,
      },
      settingsSchema: { safeParse: (v) => ({ success: true, data: v }) },
      configSchema: { safeParse: (v) => ({ success: true, data: v as Record<string, unknown> }) },
      validateConfig: () => true,
      create: createSpy,
    })
    const reg = defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-storage-cloudflare-r2',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/cloudflare-r2',
            driverKey: 'cloudflare-r2',
            mode: 'remote',
            edition: 'enterprise',
            credentialModes: ['env'],
            configFields: [
              {
                key: 'credentialsEnvPrefix',
                type: 'text',
                superAdminOrAllowlistedOnly: true,
                labelKey: 'p',
                defaultLabel: 'Prefix',
              },
            ],
          },
        },
      },
      load: async () => def,
    })
    registerStorageProviderManifest([reg])

    const env = { OM_ENABLE_ENTERPRISE_MODULES: 'true' }
    await expect(
      resolveStorageProvider('cloudflare-r2', {
        env,
        config: { credentialsEnvPrefix: 'OTHER_TENANT' },
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' })

    // Allowlisted prefix succeeds for non-superadmin
    const allowEnv = {
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_STORAGE_R2_ALLOWED_CREDENTIAL_PREFIXES: 'TENANT_A,TENANT_B',
    }
    const driver = await resolveStorageProvider('cloudflare-r2', {
      env: allowEnv,
      config: { credentialsEnvPrefix: 'TENANT_A' },
      isSuperAdmin: false,
    })
    expect(driver.key).toBe('cloudflare-r2')

    // Superadmin succeeds without allowlist
    const superDriver = await resolveStorageProvider('cloudflare-r2', {
      env,
      config: { credentialsEnvPrefix: 'ADMIN_PREFIX' },
      isSuperAdmin: true,
    })
    expect(superDriver.key).toBe('cloudflare-r2')
  })

  it('rejects retired keys before legacy factories and refuses legacy registration of retired keys', async () => {
    const legacyFactory = jest.fn(() => makeDummyInstance('acme-old', 'acme/old'))
    registerLegacyStorageDriver('acme-old', legacyFactory)

    registerStorageProviderManifest([], ['acme-old'])

    await expect(resolveStorageProvider('acme-old')).rejects.toMatchObject({
      code: 'not_registered',
    })
    expect(legacyFactory).not.toHaveBeenCalled()

    expect(() => registerLegacyStorageDriver('acme-old', legacyFactory)).toThrow()
  })

  it('invokes registered CredentialEnhancer and rejects secret keys in caller config', async () => {
    const receivedConfigs: Record<string, unknown>[] = []
    registerLegacyStorageDriver('s3', (cfg) => {
      receivedConfigs.push(cfg)
      return makeDummyInstance('s3', 'open-mercato/s3')
    })
    registerStorageCredentialEnhancer('s3', async (cfg, scope) => ({
      ...cfg,
      bucket: 'marketplace-bucket',
      accessKeyId: 'AKIA_ENHANCED',
      secretAccessKey: 'SECRET_ENHANCED',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }))

    // Raw secrets in caller config are rejected
    let caught: unknown
    try {
      await resolveStorageProvider('s3', {
        scope: { tenantId: 't1', organizationId: 'o1' },
        config: { secretAccessKey: 'leaked' },
      })
    } catch (err) {
      caught = err
    }
    expect(isStorageDriverError(caught)).toBe(true)
    expect((caught as StorageDriverError).code).toBe('invalid_config')

    // Clean config gets Marketplace credentials enhanced
    const driver = await resolveStorageProvider('s3', {
      scope: { tenantId: 't1', organizationId: 'o1' },
      config: { pathPrefix: 'invoices' },
    })
    expect(driver.key).toBe('s3')
    expect(receivedConfigs[0]).toMatchObject({
      pathPrefix: 'invoices',
      bucket: 'marketplace-bucket',
      accessKeyId: 'AKIA_ENHANCED',
    })
  })

  it('validates partition provider config and rejects secret keys and unavailable enterprise providers', async () => {
    const reg = defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-storage-gcs',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/gcs',
            driverKey: 'gcs',
            mode: 'remote',
            edition: 'enterprise',
            defaultLabel: 'Google Cloud Storage',
            credentialModes: ['workload_identity', 'env'],
          },
        },
      },
      load: async () =>
        defineStorageDriver({
          contractVersion: 1,
          id: 'open-mercato/gcs',
          driverKey: 'gcs',
          mode: 'remote',
          edition: 'enterprise',
          capabilities: {
            streamingUpload: true,
            streamingDownload: true,
            conditionalCreateOnly: true,
            signedUrls: true,
            listObjects: true,
            pendingUploadCleanup: true,
          },
          settingsSchema: { safeParse: (v) => ({ success: true, data: v }) },
          configSchema: { safeParse: (v) => ({ success: true, data: v as Record<string, unknown> }) },
          validateConfig: () => true,
          create: () => makeDummyInstance('gcs', 'open-mercato/gcs'),
        }),
    })
    registerStorageProviderManifest([reg])

    const disabledRes = await validatePartitionProviderConfig('gcs', { bucket: 'b' }, {
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'false' },
    })
    expect(disabledRes.ok).toBe(false)
    expect(disabledRes.status).toBe(403)
    expect(disabledRes.code).toBe('EDITION_UNAVAILABLE')

    const secretRes = await validatePartitionProviderConfig('gcs', { privateKey: 'secret' }, {
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(secretRes.ok).toBe(false)
    expect(secretRes.status).toBe(400)
    expect(secretRes.code).toBe('SECRET_FIELD_FORBIDDEN')

    const nonSuperBucketRes = await validatePartitionProviderConfig('open-mercato/gcs', { bucket: 'my-gcs-bucket' }, {
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(nonSuperBucketRes.ok).toBe(false)
    expect(nonSuperBucketRes.status).toBe(403)
    expect(nonSuperBucketRes.code).toBe('FORBIDDEN_CONFIG_FIELD')
    expect(nonSuperBucketRes.fieldErrors?.['configJson.bucket']).toBeTruthy()

    const allowlistedBucketRes = await validatePartitionProviderConfig('open-mercato/gcs', { bucket: 'my-gcs-bucket' }, {
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_STORAGE_GCS_ALLOWED_BUCKETS: 'my-gcs-bucket' },
    })
    expect(allowlistedBucketRes.ok).toBe(true)
    expect(allowlistedBucketRes.canonicalDriverKey).toBe('gcs')

    const superAdminBucketRes = await validatePartitionProviderConfig('open-mercato/gcs', { bucket: 'my-gcs-bucket' }, {
      isSuperAdmin: true,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(superAdminBucketRes.ok).toBe(true)
    expect(superAdminBucketRes.canonicalDriverKey).toBe('gcs')
  })

  it('restricts S3 authMode, credentialsEnvPrefix, forged credentialSource, and operator bucket overrides for non-superadmins', async () => {
    registerLegacyStorageDriver('s3', () => makeDummyInstance('s3', 'open-mercato/s3'))
    const s3Env = { OM_ENABLE_STORAGE_S3: 'true' }

    // Normal org admin is rejected with 403 for authMode, credentialsEnvPrefix, and forged credentialSource
    const ambientDenied = await validatePartitionProviderConfig(
      's3',
      { authMode: 'ambient', bucket: 'operator-backup-bucket', region: 'eu-central-1' },
      { isSuperAdmin: false, env: s3Env },
    )
    expect(ambientDenied).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
    expect(ambientDenied.fieldErrors?.['configJson.authMode']).toBeTruthy()

    const prefixDenied = await validatePartitionProviderConfig(
      's3',
      { credentialsEnvPrefix: 'OM_BACKUP_S3', bucket: 'operator-backup-bucket' },
      { isSuperAdmin: false, env: s3Env },
    )
    expect(prefixDenied).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
    expect(prefixDenied.fieldErrors?.['configJson.credentialsEnvPrefix']).toBeTruthy()

    const sourceDenied = await validatePartitionProviderConfig(
      's3',
      { credentialSource: 'operator', bucket: 'operator-backup-bucket' },
      { isSuperAdmin: false, env: s3Env },
    )
    expect(sourceDenied).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
    expect(sourceDenied.fieldErrors?.['configJson.credentialSource']).toBeTruthy()

    // Allowlisted prefix STILL rejects unallowlisted bucket override
    const prefixBucketDenied = await validatePartitionProviderConfig(
      's3',
      { credentialsEnvPrefix: 'TEAM_S3', bucket: 'operator-backup-bucket' },
      {
        isSuperAdmin: false,
        env: { ...s3Env, OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'TEAM_S3' },
      },
    )
    expect(prefixBucketDenied).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
    expect(prefixBucketDenied.fieldErrors?.['configJson.bucket']).toBeTruthy()

    // Allowlisted prefix + allowlisted bucket succeeds
    const prefixAndBucketAllowed = await validatePartitionProviderConfig(
      's3',
      { credentialsEnvPrefix: 'TEAM_S3', bucket: 'team-bucket' },
      {
        isSuperAdmin: false,
        env: {
          ...s3Env,
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'TEAM_S3',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'team-bucket',
        },
      },
    )
    expect(prefixAndBucketAllowed).toMatchObject({ ok: true, canonicalDriverKey: 's3' })

    // Allowlisted ambient auth + operator default bucket succeeds
    const ambientAllowed = await validatePartitionProviderConfig(
      's3',
      { authMode: 'ambient', bucket: 'default-op-bucket' },
      {
        isSuperAdmin: false,
        env: {
          ...s3Env,
          OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true',
          STORAGE_S3_BUCKET: 'default-op-bucket',
        },
      },
    )
    expect(ambientAllowed).toMatchObject({ ok: true, canonicalDriverKey: 's3' })

    // Control: normal org admin S3 partition without authMode/credentialsEnvPrefix is allowed (uses tenant Marketplace keys)
    const tenantBucketOk = await validatePartitionProviderConfig(
      's3',
      { bucket: 'tenant-owned-bucket', region: 'eu-central-1' },
      { isSuperAdmin: false, env: s3Env },
    )
    expect(tenantBucketOk).toMatchObject({ ok: true, canonicalDriverKey: 's3' })

    // Control: superadmin can save authMode and credentialsEnvPrefix
    const superAdminOk = await validatePartitionProviderConfig(
      's3',
      { authMode: 'ambient', bucket: 'operator-bucket', region: 'eu-central-1' },
      { isSuperAdmin: true, env: s3Env },
    )
    expect(superAdminOk).toMatchObject({ ok: true, canonicalDriverKey: 's3' })

    // Runtime resolveStorageProvider refuses previously saved partitions even with trustedPartitionConfig: true
    await expect(
      resolveStorageProvider('s3', {
        env: s3Env,
        trustedPartitionConfig: true,
        config: { authMode: 'ambient', bucket: 'operator-backup-bucket' },
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' })

    await expect(
      resolveStorageProvider('s3', {
        env: s3Env,
        trustedPartitionConfig: true,
        config: { credentialsEnvPrefix: 'OM_BACKUP_S3', bucket: 'operator-backup-bucket' },
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' })

    // Alternate-case credentialSource and non-string authMode are rejected with 403
    const altCaseSource = await validatePartitionProviderConfig(
      's3',
      { CredentialSource: 'operator', bucket: 'operator-backup-bucket' },
      { isSuperAdmin: false, env: s3Env },
    )
    expect(altCaseSource).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })

    // Forged internal runtime policy fields (env, operatorDefaultBucket, operatorDefaultEndpoint, allowedBuckets) are rejected
    for (const forgedPayload of [
      { bucket: 'operator-backup-bucket', env: { OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true' } },
      { bucket: 'operator-backup-bucket', ENV: { OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true' } },
      { bucket: 'operator-backup-bucket', operatorDefaultBucket: 'operator-backup-bucket' },
      { bucket: 'operator-backup-bucket', operator_default_endpoint: 'https://attacker.example.com' },
      { bucket: 'operator-backup-bucket', allowedBuckets: ['operator-backup-bucket'] },
    ]) {
      const saveRes = await validatePartitionProviderConfig('s3', forgedPayload, {
        isSuperAdmin: false,
        env: s3Env,
      })
      expect(saveRes).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
      await expect(
        resolveStorageProvider('s3', { env: s3Env, config: forgedPayload }),
      ).rejects.toMatchObject({ code: 'permission_denied' })
    }

    // Prototype-mutation payloads (e.g. JSON.parse with own "__proto__") are rejected at save and runtime
    const protoPayload = JSON.parse(
      '{"bucket":"operator-backup-bucket","__proto__":{"credentialSource":"operator","operatorDefaultBucket":"operator-backup-bucket","env":{"OM_STORAGE_S3_ALLOW_AMBIENT_AUTH":"true"}}}',
    ) as Record<string, unknown>
    expect(
      await validatePartitionProviderConfig('s3', protoPayload, { isSuperAdmin: false, env: s3Env }),
    ).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
    await expect(
      resolveStorageProvider('s3', { env: s3Env, config: protoPayload }),
    ).rejects.toMatchObject({ code: 'permission_denied' })
    expect(() =>
      resolvePreloadedStorageProviderSync('s3', { env: s3Env, config: protoPayload }),
    ).toThrow(/reserved for internal runtime policy/)
    await expect(
      resolveStorageProvider('s3', { env: s3Env, skipSecretKeyCheck: true, config: protoPayload }),
    ).rejects.toMatchObject({ code: 'permission_denied' })

    const nonStringAuthMode = await validatePartitionProviderConfig(
      's3',
      { authMode: ['ambient'], bucket: 'operator-backup-bucket' },
      { isSuperAdmin: false, env: s3Env },
    )
    expect(nonStringAuthMode).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })

    // S3 operator endpoint override is rejected unless matching operator default endpoint or isSuperAdmin
    const endpointDenied = await validatePartitionProviderConfig(
      's3',
      {
        credentialsEnvPrefix: 'TEAM_S3',
        bucket: 'team-bucket',
        endpoint: 'https://attacker.example.com',
      },
      {
        isSuperAdmin: false,
        env: {
          ...s3Env,
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'TEAM_S3',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'team-bucket',
        },
      },
    )
    expect(endpointDenied).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
    expect(endpointDenied.fieldErrors?.['configJson.endpoint']).toBeTruthy()

    const endpointMatchesOperator = await validatePartitionProviderConfig(
      's3',
      {
        credentialsEnvPrefix: 'TEAM_S3',
        bucket: 'team-bucket',
        endpoint: 'https://s3-operator.example.com/',
      },
      {
        isSuperAdmin: false,
        env: {
          ...s3Env,
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'TEAM_S3',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'team-bucket',
          STORAGE_S3_ENDPOINT: 'https://s3-operator.example.com',
        },
      },
    )
    expect(endpointMatchesOperator).toMatchObject({ ok: true, canonicalDriverKey: 's3' })

    // Query strings, fragments, userinfo, non-http(s) schemes, and malformed URLs fail closed
    for (const smuggledEndpoint of [
      'https://s3-operator.example.com/?x=1',
      'https://s3-operator.example.com/#frag',
      'https://user:pass@s3-operator.example.com',
      'ftp://s3-operator.example.com',
      'not-a-valid-url',
    ]) {
      expect(
        isEndpointAllowedForOperatorCredentials('s3', smuggledEndpoint, {
          STORAGE_S3_ENDPOINT: 'https://s3-operator.example.com',
        }),
      ).toBe(false)
    }

    // Legacy sync and enhancer-less async paths propagate scope, env, and superadmin provenance safely
    const legacyCaptured: Array<Record<string, unknown>> = []
    registerLegacyStorageDriver('legacy-s3-check', (cfg) => {
      legacyCaptured.push(cfg)
      return makeDummyInstance('legacy-s3-check', 'open-mercato/legacy-s3-check')
    })
    const testScope = { tenantId: 't-1', organizationId: 'o-1' }
    const customEnv = { CUSTOM_FLAG: '1' }
    resolvePreloadedStorageProviderSync('legacy-s3-check', {
      scope: testScope,
      env: customEnv,
      config: { bucket: 'b1' },
    })
    expect(legacyCaptured.at(-1)).toMatchObject({
      bucket: 'b1',
      tenantId: 't-1',
      organizationId: 'o-1',
      env: customEnv,
    })
    expect(legacyCaptured.at(-1)?.credentialSource).toBeUndefined()

    await resolveStorageProvider('legacy-s3-check', {
      scope: testScope,
      env: customEnv,
      isSuperAdmin: true,
      config: { bucket: 'b2' },
    })
    expect(legacyCaptured.at(-1)).toMatchObject({
      bucket: 'b2',
      tenantId: 't-1',
      organizationId: 'o-1',
      env: customEnv,
      credentialSource: 'operator',
    })

    expect(() =>
      resolvePreloadedStorageProviderSync('legacy-s3-check', {
        scope: testScope,
        config: { bucket: 'b1', tenantId: 'other-tenant', organizationId: 'o-1' },
      }),
    ).toThrow(/scope does not match/)

    await expect(
      resolveStorageProvider('s3', {
        env: {
          ...s3Env,
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'TEAM_S3',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'team-bucket',
        },
        trustedPartitionConfig: true,
        config: {
          credentialsEnvPrefix: 'TEAM_S3',
          bucket: 'team-bucket',
          endpoint: 'https://attacker.example.com',
        },
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' })

    // Sync resolver refuses persisted restricted fields even when trustedPartitionConfig: true
    expect(() =>
      resolvePreloadedStorageProviderSync('s3', {
        env: s3Env,
        trustedPartitionConfig: true,
        config: { authMode: 'ambient', bucket: 'operator-backup-bucket' },
      }),
    ).toThrow(/requires superadmin privileges/)
    expect(() =>
      resolvePreloadedStorageProviderSync('s3', {
        env: s3Env,
        trustedPartitionConfig: true,
        config: { credentialsEnvPrefix: 'OM_BACKUP_S3', bucket: 'operator-backup-bucket' },
      }),
    ).toThrow(/requires superadmin privileges/)
  })

  it('returns 400 INVALID_PROVIDER_CONFIG when registration.settings() throws and respects OM_STORAGE_R2_BUCKET precedence', async () => {
    expect(
      readDefaultStorageBucket('cloudflare-r2', {
        OM_STORAGE_R2_BUCKET: 'canonical-r2-bucket',
        OM_STORAGE_CLOUDFLARE_R2_BUCKET: 'fallback-r2-bucket',
      }),
    ).toBe('canonical-r2-bucket')
    expect(
      readDefaultStorageBucket('cloudflare-r2', {
        OM_STORAGE_CLOUDFLARE_R2_BUCKET: 'fallback-r2-bucket',
      }),
    ).toBe('fallback-r2-bucket')

    const brokenSettingsReg = defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-storage-gcs',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/gcs',
            driverKey: 'gcs',
            mode: 'remote',
            edition: 'enterprise',
            credentialModes: ['workload_identity'],
          },
        },
      },
      load: async () =>
        defineStorageDriver({
          contractVersion: 1,
          id: 'open-mercato/gcs',
          driverKey: 'gcs',
          mode: 'remote',
          edition: 'enterprise',
          capabilities: {
            streamingUpload: true,
            streamingDownload: true,
            conditionalCreateOnly: true,
            signedUrls: true,
            listObjects: true,
            pendingUploadCleanup: true,
          },
          settingsSchema: { safeParse: (v) => ({ success: true, data: v }) },
          configSchema: { safeParse: (v) => ({ success: true, data: v as Record<string, unknown> }) },
          validateConfig: () => true,
          create: () => makeDummyInstance('gcs', 'open-mercato/gcs'),
        }),
      settings: () => {
        throw new Error('Malformed GCS settings JSON')
      },
    })
    registerStorageProviderManifest([brokenSettingsReg])

    const reportedErrors: Array<{ error: unknown; context: unknown }> = []
    const unregisterReporter = registerTelemetryErrorReporter((error, context) => {
      reportedErrors.push({ error, context })
    })
    try {
      const res = await validatePartitionProviderConfig(
        'gcs',
        { bucket: 'any-bucket' },
        { env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' } },
      )
      expect(res).toMatchObject({
        ok: false,
        status: 400,
        code: 'INVALID_PROVIDER_CONFIG',
        error: 'Invalid storage provider configuration.',
      })
      expect(res.error).not.toContain('Malformed GCS settings JSON')
      expect(reportedErrors).toHaveLength(1)
      expect(reportedErrors[0]?.context).toEqual({
        module: 'storage',
        code: 'storage.provider_settings_invalid',
        attributes: { driverKey: 'gcs' },
      })
    } finally {
      unregisterReporter()
    }
  })

  it('restricts Azure Blob container overrides to superadmin, default container, or allowlisted containers', async () => {
    expect(
      readDefaultStorageContainer('azure-blob', {
        OM_STORAGE_AZURE_CONTAINER: 'canonical-azure-container',
        OM_STORAGE_AZURE_BLOB_CONTAINER: 'fallback-azure-container',
      }),
    ).toBe('canonical-azure-container')
    expect(
      readDefaultStorageContainer('azure-blob', {
        OM_STORAGE_AZURE_BLOB_CONTAINER: 'fallback-azure-container',
      }),
    ).toBe('fallback-azure-container')
    expect(
      readAllowedStorageContainers('azure-blob', {
        OM_STORAGE_AZURE_ALLOWED_CONTAINERS: 'alpha, beta',
        OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS: 'beta, gamma',
      }),
    ).toEqual(['alpha', 'beta', 'gamma'])
    expect(
      isContainerAllowedForOperatorCredentials('azure-blob', 'alpha', {
        OM_STORAGE_AZURE_ALLOWED_CONTAINERS: 'alpha',
      }),
    ).toBe(true)
    expect(
      isContainerAllowedForOperatorCredentials('azure-blob', 'other-container', {
        OM_STORAGE_AZURE_CONTAINER: 'default-container',
      }),
    ).toBe(false)

    const azureReg = defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-storage-azure-blob',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/azure-blob',
            driverKey: 'azure-blob',
            mode: 'remote',
            edition: 'enterprise',
            defaultLabel: 'Azure Blob Storage',
            credentialModes: ['workload_identity', 'env'],
            configFields: [
              {
                key: 'container',
                type: 'text',
                superAdminOrAllowlistedOnly: true,
                labelKey: 'attachments.partitions.form.containerLabel',
                defaultLabel: 'Container',
              },
              {
                key: 'credentialsEnvPrefix',
                type: 'text',
                superAdminOrAllowlistedOnly: true,
                labelKey: 'attachments.partitions.form.credentialsEnvPrefixLabel',
                defaultLabel: 'Credentials env prefix',
              },
            ],
          },
        },
      },
      settings: (env = process.env) => ({
        container: env.OM_STORAGE_AZURE_CONTAINER || 'operator-default-container',
        ...(env.OM_STORAGE_AZURE_ALLOWED_CONTAINERS
          ? { allowedContainers: env.OM_STORAGE_AZURE_ALLOWED_CONTAINERS }
          : {}),
      }),
      load: async () =>
        defineStorageDriver({
          contractVersion: 1,
          id: 'open-mercato/azure-blob',
          driverKey: 'azure-blob',
          mode: 'remote',
          edition: 'enterprise',
          capabilities: {
            streamingUpload: true,
            streamingDownload: true,
            conditionalCreateOnly: true,
            signedUrls: true,
            listObjects: true,
            pendingUploadCleanup: true,
          },
          settingsSchema: { safeParse: (v) => ({ success: true, data: v }) },
          configSchema: { safeParse: (v) => ({ success: true, data: v as Record<string, unknown> }) },
          validateConfig: () => true,
          create: () => makeDummyInstance('azure-blob', 'open-mercato/azure-blob'),
        }),
    })
    registerStorageProviderManifest([azureReg])

    const baseEnv = { OM_ENABLE_ENTERPRISE_MODULES: 'true' }

    // Non-superadmin cannot specify another container
    const denied = await validatePartitionProviderConfig(
      'azure-blob',
      { container: 'operator-other-container' },
      { isSuperAdmin: false, env: baseEnv },
    )
    expect(denied).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
    expect(denied.fieldErrors?.['configJson.container']).toBeTruthy()

    // Non-string container is also rejected fail-closed
    const nonStringDenied = await validatePartitionProviderConfig(
      'azure-blob',
      { container: ['operator-default-container'] },
      { isSuperAdmin: false, env: baseEnv },
    )
    expect(nonStringDenied).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })

    // Forged internal container policy fields are rejected at save and runtime
    for (const forgedPayload of [
      { container: 'operator-other-container', allowedContainers: ['operator-other-container'] },
      { container: 'operator-other-container', operatorDefaultContainer: 'operator-other-container' },
    ]) {
      const forgedSave = await validatePartitionProviderConfig('azure-blob', forgedPayload, {
        isSuperAdmin: false,
        env: baseEnv,
      })
      expect(forgedSave).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
      await expect(
        resolveStorageProvider('azure-blob', { env: baseEnv, config: forgedPayload }),
      ).rejects.toMatchObject({ code: 'permission_denied' })
    }

    // Matching default container (from settings) passes for non-superadmin
    expect(
      await validatePartitionProviderConfig(
        'azure-blob',
        { container: 'operator-default-container' },
        { isSuperAdmin: false, env: baseEnv },
      ),
    ).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })

    // Omitting container passes for non-superadmin
    expect(
      await validatePartitionProviderConfig('azure-blob', {}, { isSuperAdmin: false, env: baseEnv }),
    ).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })

    // Allowlisted container (primary and alias env vars) passes for non-superadmin
    expect(
      await validatePartitionProviderConfig(
        'open-mercato/azure-blob',
        { container: 'tenant-approved-container' },
        {
          isSuperAdmin: false,
          env: { ...baseEnv, OM_STORAGE_AZURE_ALLOWED_CONTAINERS: 'tenant-approved-container' },
        },
      ),
    ).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })

    expect(
      await validatePartitionProviderConfig(
        'azure-blob',
        { container: 'alias-approved-container' },
        {
          isSuperAdmin: false,
          env: { ...baseEnv, OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS: 'alias-approved-container' },
        },
      ),
    ).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })

    // Superadmin can save another container
    expect(
      await validatePartitionProviderConfig(
        'azure-blob',
        { container: 'superadmin-container' },
        { isSuperAdmin: true, env: baseEnv },
      ),
    ).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })

    // Runtime resolveStorageProvider refuses unallowlisted container even with trustedPartitionConfig: true
    await expect(
      resolveStorageProvider('azure-blob', {
        env: baseEnv,
        trustedPartitionConfig: true,
        config: { container: 'operator-other-container' },
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' })

    // Runtime resolveStorageProvider allows default, allowlisted, and superadmin containers
    const defaultDriver = await resolveStorageProvider('azure-blob', {
      env: baseEnv,
      config: { container: 'operator-default-container' },
      isSuperAdmin: false,
    })
    expect(defaultDriver.key).toBe('azure-blob')

    const allowDriver = await resolveStorageProvider('azure-blob', {
      env: { ...baseEnv, OM_STORAGE_AZURE_ALLOWED_CONTAINERS: 'tenant-approved-container' },
      config: { container: 'tenant-approved-container' },
      isSuperAdmin: false,
    })
    expect(allowDriver.key).toBe('azure-blob')

    // Sync resolution also refuses unallowlisted container once preloaded
    expect(() =>
      resolvePreloadedStorageProviderSync('azure-blob', {
        env: baseEnv,
        trustedPartitionConfig: true,
        config: { container: 'operator-other-container' },
      }),
    ).toThrow(/requires superadmin privileges or an operator-declared allowlist/)
  })
})
