/** @jest-environment node */

const mockRegisterExternalStorageDriver = jest.fn()
const mockRegisterExternalCredentialEnhancer = jest.fn()

jest.mock('@open-mercato/core/modules/attachments/lib/drivers', () => ({
  registerStorageDriverValidator: jest.fn(),
  registerExternalStorageDriver: (...args: unknown[]) => mockRegisterExternalStorageDriver(...args),
  registerExternalCredentialEnhancer: (...args: unknown[]) => mockRegisterExternalCredentialEnhancer(...args),
}))

import { register } from '../di'
import { asValue, createContainer } from 'awilix'
import { getProcessDiRegistrar, runProcessActivations } from '@open-mercato/shared/lib/di/process-registrar'
import { runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CredentialsEncryptionUnavailableError } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import type { registerExternalCredentialEnhancer } from '@open-mercato/core/modules/attachments/lib/drivers'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))

type CredentialEnhancer = Parameters<typeof registerExternalCredentialEnhancer>[1]

describe('storage_s3 DI registration', () => {
  beforeEach(() => {
    mockRegisterExternalCredentialEnhancer.mockClear()
  })

  it('fails closed when the tenant credential lookup fails', async () => {
    const container = {
      register: jest.fn(),
      resolve: jest.fn().mockReturnValue({
        resolve: jest.fn().mockRejectedValue(new Error('credentials unavailable')),
      }),
    }

    register(container as never)

    const enhancer = mockRegisterExternalCredentialEnhancer.mock.calls.at(-1)?.[1]
    expect(enhancer).toBeDefined()

    await expect(
      enhancer(
        { bucket: 'tenant-bucket' },
        { organizationId: 'org-owned', tenantId: 'tenant-owned' },
      ),
    ).rejects.toThrow('credentials unavailable')
  })
})


describe('storage_s3 process credential enhancer', () => {
  beforeEach(() => {
    mockRegisterExternalCredentialEnhancer.mockClear()
    jest.mocked(createRequestContainer).mockReset()
  })

  it('uses the invoking scope and passes explicit tenant/organization through unchanged', async () => {
    const root = createContainer()
    await getProcessDiRegistrar(register)!(root)
    expect(mockRegisterExternalCredentialEnhancer).not.toHaveBeenCalled()
    runProcessActivations(root)
    const enhancer = mockRegisterExternalCredentialEnhancer.mock.calls.at(-1)![1] as CredentialEnhancer
    const firstCredentials = jest.fn(async () => ({
      accessKeyId: 'first-key',
      secretAccessKey: 'first-secret',
      bucket: 'first',
      region: 'eu-central-1',
    }))
    const secondCredentials = jest.fn(async () => ({
      accessKeyId: 'second-key',
      secretAccessKey: 'second-secret',
      bucket: 'second',
      region: 'eu-central-1',
    }))
    const first = root.createScope().register({ integrationCredentialsService: asValue({ resolve: firstCredentials }) })
    const second = root.createScope().register({ integrationCredentialsService: asValue({ resolve: secondCredentials }) })
    const firstScope = { tenantId: 'tenant-a', organizationId: 'org-a' }
    const secondScope = { tenantId: 'tenant-b', organizationId: 'org-b' }
    const [firstConfig, secondConfig] = await Promise.all([
      runWithRequestScopeContainer(first, () => enhancer({ bucket: 'first' }, firstScope)),
      runWithRequestScopeContainer(second, () => enhancer({ bucket: 'second' }, secondScope)),
    ])
    expect(firstConfig).toMatchObject({ ...firstScope, accessKeyId: 'first-key', credentialSource: 'tenant_integration' })
    expect(secondConfig).toMatchObject({ ...secondScope, accessKeyId: 'second-key', credentialSource: 'tenant_integration' })
    expect(firstCredentials).toHaveBeenCalledWith('storage_s3', firstScope)
    expect(secondCredentials).toHaveBeenCalledWith('storage_s3', secondScope)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('uses the partition bucket and default region for stored explicit keys without location fields', async () => {
    const root = createContainer()
    await getProcessDiRegistrar(register)!(root)
    runProcessActivations(root)
    const enhancer = mockRegisterExternalCredentialEnhancer.mock.calls.at(-1)![1] as CredentialEnhancer
    const caller = root.createScope().register({
      integrationCredentialsService: asValue({
        resolve: async () => ({ accessKeyId: 'legacy-key', secretAccessKey: 'legacy-secret' }),
      }),
    })
    const scope = { tenantId: 'tenant', organizationId: 'org' }
    await expect(runWithRequestScopeContainer(caller, () => enhancer({ bucket: 'partition-bucket' }, scope)))
      .resolves.toMatchObject({
        ...scope,
        bucket: 'partition-bucket',
        region: 'us-east-1',
        credentialSource: 'tenant_integration',
      })
  })

  it('creates and disposes its own caller outside execution context', async () => {
    const root = createContainer()
    await getProcessDiRegistrar(register)!(root)
    runProcessActivations(root)
    const enhancer = mockRegisterExternalCredentialEnhancer.mock.calls.at(-1)![1] as CredentialEnhancer
    const credentials = jest.fn(async () => null)
    const caller = root.createScope().register({ integrationCredentialsService: asValue({ resolve: credentials }) })
    const dispose = jest.spyOn(caller, 'dispose')
    jest.mocked(createRequestContainer).mockResolvedValue(caller)
    const scope = { tenantId: 'tenant', organizationId: 'org' }
    await expect(enhancer({ bucket: 'owned' }, scope)).resolves.toEqual({ bucket: 'owned', ...scope })
    expect(credentials).toHaveBeenCalledWith('storage_s3', scope)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('refuses unallowlisted authMode, credentialsEnvPrefix, and forged credentialSource on persisted partition configs', async () => {
    const prevAllowedPrefixes = process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
    const prevAllowAmbient = process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
    const prevAllowedBuckets = process.env.OM_STORAGE_S3_ALLOWED_BUCKETS
    delete process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
    delete process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
    delete process.env.OM_STORAGE_S3_ALLOWED_BUCKETS

    try {
      const root = createContainer()
      await getProcessDiRegistrar(register)!(root)
      runProcessActivations(root)
      const enhancer = mockRegisterExternalCredentialEnhancer.mock.calls.at(-1)![1] as CredentialEnhancer
      const resolveCreds = jest.fn(async () => ({
        accessKeyId: 'tenant-key',
        secretAccessKey: 'tenant-secret',
        bucket: 'tenant-bucket',
        region: 'eu-central-1',
      }))
      const scopeContainer = root.createScope().register({
        integrationCredentialsService: asValue({ resolve: resolveCreds }),
      })
      const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer({ authMode: 'ambient', bucket: 'operator-backup-bucket' }, scope)),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer({ credentialsEnvPrefix: 'OM_BACKUP_S3', bucket: 'operator-backup-bucket' }, scope)),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer({ credentialSource: 'operator', bucket: 'operator-backup-bucket' }, scope)),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer({ CredentialSource: 'operator', bucket: 'operator-backup-bucket' }, scope)),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer({ credential_source: 'tenant_integration', bucket: 'operator-backup-bucket' }, scope)),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      for (const forged of [
        { bucket: 'operator-backup-bucket', env: { OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true' } },
        { bucket: 'operator-backup-bucket', ENV: {} },
        { bucket: 'operator-backup-bucket', operatorDefaultBucket: 'operator-backup-bucket' },
        { bucket: 'operator-backup-bucket', operator_default_endpoint: 'https://attacker.example.com' },
        { bucket: 'operator-backup-bucket', allowedBuckets: ['operator-backup-bucket'] },
        JSON.parse('{"bucket":"operator-backup-bucket","__proto__":{"credentialSource":"operator"}}') as Record<string, unknown>,
      ]) {
        await expect(
          runWithRequestScopeContainer(scopeContainer, () => enhancer(forged, scope)),
        ).rejects.toMatchObject({ code: 'permission_denied' })
      }

      expect(resolveCreds).not.toHaveBeenCalled()

      // Allowlisted prefix with unallowlisted bucket is still refused
      process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES = 'TEAM_S3'
      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer({ credentialsEnvPrefix: 'TEAM_S3', bucket: 'operator-backup-bucket' }, scope)),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      // Allowlisted prefix + allowlisted bucket passes enhancer
      process.env.OM_STORAGE_S3_ALLOWED_BUCKETS = 'team-bucket'
      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer({ credentialsEnvPrefix: 'TEAM_S3', bucket: 'team-bucket' }, scope)),
      ).resolves.toMatchObject({
        credentialsEnvPrefix: 'TEAM_S3',
        bucket: 'team-bucket',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      // Allowlisted prefix + allowlisted bucket STILL rejects attacker endpoint override
      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer(
            { credentialsEnvPrefix: 'TEAM_S3', bucket: 'team-bucket', endpoint: 'https://attacker.example.com' },
            scope,
          )),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      // Context with isSuperAdmin: true allows operator credentials without env allowlists
      delete process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
      delete process.env.OM_STORAGE_S3_ALLOWED_BUCKETS
      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          (enhancer as (
            cfg: Record<string, unknown>,
            s: { organizationId: string | null; tenantId: string | null },
            ctx?: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>)(
            { authMode: 'ambient', bucket: 'operator-backup-bucket' },
            scope,
            { isSuperAdmin: true },
          )),
      ).resolves.toMatchObject({
        authMode: 'ambient',
        bucket: 'operator-backup-bucket',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      // Context with explicit env + defaultBucket allows operator credentials without mutating process.env
      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          (enhancer as (
            cfg: Record<string, unknown>,
            s: { organizationId: string | null; tenantId: string | null },
            ctx?: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>)(
            { credentialsEnvPrefix: 'CTX_S3', bucket: 'ctx-default-bucket' },
            scope,
            {
              env: { OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'CTX_S3' },
              defaultBucket: 'ctx-default-bucket',
            },
          )),
      ).resolves.toMatchObject({
        credentialsEnvPrefix: 'CTX_S3',
        bucket: 'ctx-default-bucket',
      })

      // Partial/whitespace explicit keys in config fail closed with invalid_config
      await expect(
        runWithRequestScopeContainer(scopeContainer, () =>
          enhancer({ bucket: 'tenant-bucket', accessKeyId: 'ONLY_KEY' }, scope)),
      ).rejects.toMatchObject({ code: 'invalid_config' })
    } finally {
      if (prevAllowedPrefixes === undefined) delete process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
      else process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES = prevAllowedPrefixes
      if (prevAllowAmbient === undefined) delete process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
      else process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH = prevAllowAmbient
      if (prevAllowedBuckets === undefined) delete process.env.OM_STORAGE_S3_ALLOWED_BUCKETS
      else process.env.OM_STORAGE_S3_ALLOWED_BUCKETS = prevAllowedBuckets
    }
  })

  it.each([
    { bucket: 'tenant-bucket', region: 'eu-central-1', authMode: 'ambient' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', authMode: 'iam_role' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', credentialsEnvPrefix: 'AWS' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', accessKeyId: '', secretAccessKey: '' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', accessKeyId: 'k', secretAccessKey: 's', pathPrefix: 'evil/' },
  ])('throws invalid_config unconditionally under legacy policy when marketplace credentials are unsafe: %j', async (unsafeCreds) => {
    const previousPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY
    process.env.OM_ATTACHMENT_STORAGE_POLICY = 'legacy'
    try {
      const root = createContainer()
      await getProcessDiRegistrar(register)!(root)
      runProcessActivations(root)
      const enhancer = mockRegisterExternalCredentialEnhancer.mock.calls.at(-1)![1] as CredentialEnhancer
      const scopeContainer = root.createScope().register({
        integrationCredentialsService: asValue({ resolve: jest.fn(async () => unsafeCreds) }),
      })
      const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
      await expect(
        runWithRequestScopeContainer(scopeContainer, () => enhancer({ bucket: 'partition-bucket' }, scope)),
      ).rejects.toMatchObject({
        code: 'invalid_config',
        message: expect.stringMatching(/explicit access keys/),
      })
    } finally {
      if (previousPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
      else process.env.OM_ATTACHMENT_STORAGE_POLICY = previousPolicy
    }
  })
  it.each(['undecryptable', 'no-dek', 'sealed-while-disabled'] as const)(
    'rethrows CredentialsEncryptionUnavailableError (%s) under legacy policy instead of falling back to ambient host IAM',
    async (reason) => {
      const previousPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY
      process.env.OM_ATTACHMENT_STORAGE_POLICY = 'legacy'
      try {
        const root = createContainer()
        await getProcessDiRegistrar(register)!(root)
        runProcessActivations(root)
        const enhancer = mockRegisterExternalCredentialEnhancer.mock.calls.at(-1)![1] as CredentialEnhancer
        const scopeContainer = root.createScope().register({
          integrationCredentialsService: asValue({
            resolve: jest.fn(async () => {
              throw new CredentialsEncryptionUnavailableError('tenant-1', reason)
            }),
          }),
        })
        const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
        await expect(
          runWithRequestScopeContainer(scopeContainer, () => enhancer({ bucket: 'partition-bucket' }, scope)),
        ).rejects.toBeInstanceOf(CredentialsEncryptionUnavailableError)
      } finally {
        if (previousPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
        else process.env.OM_ATTACHMENT_STORAGE_POLICY = previousPolicy
      }
    },
  )
})

describe('storage_s3 tenant service credentials', () => {
  it.each([
    { bucket: 'tenant-bucket', region: 'eu-central-1', authMode: 'ambient' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', authMode: 'iam_role' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', credentialsEnvPrefix: 'AWS' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', accessKeyId: '', secretAccessKey: '' },
  ])('rejects unsafe stored credentials through the DI service: %j', async (credentials) => {
    const resolveCredentials = jest.fn().mockResolvedValue(credentials)
    const container = createContainer()
    container.register({
      integrationCredentialsService: asValue({ resolve: resolveCredentials }),
      attachmentQuotaService: asValue({}),
    })
    register(container)
    const service = container.resolve('storageService')
    await expect(service._resolveService({ tenantId: 'tenant-1', organizationId: 'org-1' }))
      .rejects.toThrow(/explicit access keys/)
    expect(resolveCredentials).toHaveBeenCalledWith('storage_s3', { tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('rejects partition endpoint or conflicting region overrides when tenant integration credentials are used', async () => {
    const root = createContainer()
    await getProcessDiRegistrar(register)!(root)
    runProcessActivations(root)
    const enhancer = mockRegisterExternalCredentialEnhancer.mock.calls.at(-1)![1] as CredentialEnhancer
    const scopeContainer = root.createScope().register({
      integrationCredentialsService: asValue({
        resolve: jest.fn(async () => ({
          accessKeyId: 'tenant-key',
          secretAccessKey: 'tenant-secret',
          bucket: 'tenant-bucket',
          region: 'eu-central-1',
        })),
      }),
    })
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

    await expect(
      runWithRequestScopeContainer(scopeContainer, () =>
        enhancer({ bucket: 'tenant-bucket', endpoint: 'https://attacker.example.com' }, scope)),
    ).rejects.toMatchObject({ code: 'invalid_config' })

    await expect(
      runWithRequestScopeContainer(scopeContainer, () =>
        enhancer({ bucket: 'tenant-bucket', region: 'us-west-2' }, scope)),
    ).rejects.toMatchObject({ code: 'invalid_config' })
  })
})
