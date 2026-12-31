import { asFunction, asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { getRequestScopeContainer, runInRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import {
  registerExternalStorageDriver,
  registerStorageDriverValidator,
  getAttachmentStoragePolicy,
  registerExternalCredentialEnhancer,
} from '@open-mercato/core/modules/attachments/lib/drivers'
<<<<<<< HEAD
=======
import {
  isAmbientAuthAllowed,
  isBucketAllowedForOperatorCredentials,
  isEndpointAllowedForOperatorCredentials,
  readAllowedCredentialPrefixes,
  registerStorageCredentialEnhancer,
  registerStorageProviderMetadata,
  type StorageCredentialEnhancer,
} from '@open-mercato/shared/lib/storage/storage-host'
import { StorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  integrationCredentialsValidatorKey,
  type EffectiveCredentialsValidator,
} from '@open-mercato/core/modules/integrations/lib/credentials-field-validation'
import { tenantS3CredentialsSchema } from './data/validators'
import { S3_STORAGE_PROVIDER_DESCRIPTOR } from '../../driver'
>>>>>>> c97ee4f9e0 (fix(storage_s3): restrict operator AWS identity and bucket overrides on partitions (#14414))
import { validateS3StorageConfiguration } from './lib/storage-validation'
import { S3StorageDriver } from './lib/s3-driver'
import { createStorageService } from './lib/storage-service'
import type { AttachmentQuotaService } from '@open-mercato/core/modules/attachments/lib/quota-service'
import { s3HealthCheck } from './lib/health'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { scheduleStorageS3QuotaRecovery } from './lib/quota-recovery-queue'

const logger = createLogger('storage_s3')

type IntegrationCredentialsService = {
  resolve(integrationId: string, scope: { tenantId: string; organizationId: string }): Promise<Record<string, unknown> | null>
}

// Module-level registration — runs at import time, before any DI container is built.
// This avoids the singleton-proxy resolution issue when registering via DI.
registerStorageDriverValidator('s3', validateS3StorageConfiguration)
registerExternalStorageDriver('s3', (config: Record<string, unknown>) => {
  logger.debug('Creating S3StorageDriver', {
    bucket: config.bucket,
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle,
    hasAccessKey: Boolean(config.accessKeyId),
    hasCredentialsEnvPrefix: Boolean(config.credentialsEnvPrefix),
  })
  return new S3StorageDriver(config)
})

function registerCredentialEnhancer(
  resolveCredentials: (scope: { tenantId: string; organizationId: string }) => Promise<Record<string, unknown> | null>,
) {
<<<<<<< HEAD
  registerExternalCredentialEnhancer('s3', async (config, scope) => {
    const scopedConfig = {
      ...config,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    }
    if (config.credentialsEnvPrefix || config.accessKeyId || config.authMode) return scopedConfig
=======
  const enhancer: StorageCredentialEnhancer = async (config, scope, context) => {
    const env = context?.env ?? process.env
    const isSuperAdmin = context?.isSuperAdmin === true
    const bucketPolicy = {
      defaultBucket: context?.defaultBucket,
      allowedBuckets: context?.allowedBuckets,
    }
    const endpointPolicy = {
      defaultEndpoint: context?.defaultEndpoint,
    }

    const prototypePollutionKeys = new Set(['__proto__', 'constructor', 'prototype'])
    const reservedInternalKeys = new Set([
      'credentialsource',
      'env',
      'operatordefaultbucket',
      'operatordefaultendpoint',
      'allowedbuckets',
      'proto',
      'constructor',
      'prototype',
    ])
    for (const [key, value] of Object.entries(config)) {
      if (value === undefined) continue
      if (prototypePollutionKeys.has(key)) {
        throw new StorageDriverError(
          'permission_denied',
          `[internal] Partition S3 configuration cannot declare internal field "${key}"`,
        )
      }
      const normalized = key.trim().toLowerCase().replace(/[_-]/g, '')
      if (!reservedInternalKeys.has(normalized)) continue
      if (normalized === 'credentialsource' && key === 'credentialSource' && value === 'tenant_integration') {
        continue
      }
      throw new StorageDriverError(
        'permission_denied',
        `[internal] Partition S3 configuration cannot declare internal field "${key}"`,
      )
    }

    const sanitizedConfig: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(config)) {
      if (prototypePollutionKeys.has(key)) continue
      const normalized = key.trim().toLowerCase().replace(/[_-]/g, '')
      if (reservedInternalKeys.has(normalized)) {
        if (key === 'credentialSource' && value === 'tenant_integration') {
          Object.defineProperty(sanitizedConfig, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          })
        }
        continue
      }
      Object.defineProperty(sanitizedConfig, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }

    const scopedConfig: Record<string, unknown> = {
      ...sanitizedConfig,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    }
    const operatorContextMeta: Record<string, unknown> = {
      ...(isSuperAdmin ? { credentialSource: 'operator' } : {}),
      ...(context?.env !== undefined ? { env: context.env } : {}),
      ...(context?.defaultBucket ? { operatorDefaultBucket: context.defaultBucket } : {}),
      ...(context?.allowedBuckets && context.allowedBuckets.length > 0 ? { allowedBuckets: context.allowedBuckets } : {}),
      ...(context?.defaultEndpoint ? { operatorDefaultEndpoint: context.defaultEndpoint } : {}),
    }

    const bucket = typeof sanitizedConfig.bucket === 'string' ? sanitizedConfig.bucket.trim() : undefined
    const endpoint = typeof sanitizedConfig.endpoint === 'string' ? sanitizedConfig.endpoint.trim() : undefined

    if (sanitizedConfig.credentialsEnvPrefix !== undefined && sanitizedConfig.credentialsEnvPrefix !== null && sanitizedConfig.credentialsEnvPrefix !== '') {
      const prefix = typeof sanitizedConfig.credentialsEnvPrefix === 'string' ? sanitizedConfig.credentialsEnvPrefix.trim() : ''
      if (!isSuperAdmin) {
        if (!prefix || !readAllowedCredentialPrefixes('s3', env).includes(prefix)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] S3 credentialsEnvPrefix requires superadmin privileges or an operator-declared allowlist',
          )
        }
        if (bucket && !isBucketAllowedForOperatorCredentials('s3', bucket, env, bucketPolicy)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] S3 bucket override is not allowed with operator credentials',
          )
        }
        if (endpoint && !isEndpointAllowedForOperatorCredentials('s3', endpoint, env, endpointPolicy)) {
          throw new StorageDriverError(
            'permission_denied',
            '[internal] S3 endpoint override is not allowed with operator credentials',
          )
        }
      }
      return { ...scopedConfig, ...operatorContextMeta }
    }

    if (sanitizedConfig.authMode !== undefined && sanitizedConfig.authMode !== null && sanitizedConfig.authMode !== '') {
      const authMode = typeof sanitizedConfig.authMode === 'string' ? sanitizedConfig.authMode.trim() : ''
      if (authMode === 'ambient') {
        if (!isSuperAdmin) {
          if (!isAmbientAuthAllowed('s3', env)) {
            throw new StorageDriverError(
              'permission_denied',
              '[internal] Ambient AWS credentials are not allowed for scoped S3 storage',
            )
          }
          if (bucket && !isBucketAllowedForOperatorCredentials('s3', bucket, env, bucketPolicy)) {
            throw new StorageDriverError(
              'permission_denied',
              '[internal] S3 bucket override is not allowed with operator credentials',
            )
          }
          if (endpoint && !isEndpointAllowedForOperatorCredentials('s3', endpoint, env, endpointPolicy)) {
            throw new StorageDriverError(
              'permission_denied',
              '[internal] S3 endpoint override is not allowed with operator credentials',
            )
          }
        }
        return { ...scopedConfig, ...operatorContextMeta }
      }
      if (authMode !== 'access_keys') {
        throw new StorageDriverError(
          'permission_denied',
          '[internal] Unsupported authMode for scoped S3 storage',
        )
      }
    }

    const hasRawAccessKey = sanitizedConfig.accessKeyId !== undefined
    const hasRawSecretKey = sanitizedConfig.secretAccessKey !== undefined
    if (hasRawAccessKey || hasRawSecretKey) {
      const validAccessKey = typeof sanitizedConfig.accessKeyId === 'string' && sanitizedConfig.accessKeyId.trim().length > 0
      const validSecretKey = typeof sanitizedConfig.secretAccessKey === 'string' && sanitizedConfig.secretAccessKey.trim().length > 0
      if (!validAccessKey || !validSecretKey) {
        throw new StorageDriverError(
          'invalid_config',
          '[internal] S3 requires both non-blank accessKeyId and secretAccessKey',
        )
      }
      return scopedConfig
    }
    let creds: Record<string, unknown> | null
>>>>>>> c97ee4f9e0 (fix(storage_s3): restrict operator AWS identity and bucket overrides on partitions (#14414))
    try {
      const creds = await resolveCredentials(scope)
      if (!creds) {
        logger.debug('No marketplace credentials found for scope', { tenantId: scope.tenantId, organizationId: scope.organizationId })
        return scopedConfig
      }
      logger.debug('Injecting marketplace credentials into S3 driver config')
      return {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        authMode: creds.authMode,
        bucket: config.bucket ?? (creds.bucket ? String(creds.bucket) : undefined),
        region: config.region ?? (creds.region ? String(creds.region) : undefined),
        endpoint: config.endpoint ?? (creds.endpoint ? String(creds.endpoint) : undefined),
        forcePathStyle: config.forcePathStyle ?? Boolean(creds.forcePathStyle),
        accessKeyId: creds.accessKeyId ? String(creds.accessKeyId) : undefined,
        secretAccessKey: creds.secretAccessKey ? String(creds.secretAccessKey) : undefined,
        sessionToken: creds.sessionToken ? String(creds.sessionToken) : undefined,
      }
    } catch (err) {
<<<<<<< HEAD
      if (getAttachmentStoragePolicy() === 'strict') throw err
      logger.warn('Credential enhancer failed, using scoped partition config', { err })
      return scopedConfig
    }
  })
=======
      reportTelemetryError(err, {
        module: 'storage_s3',
        code: 'storage_s3.credential_enhancer_failed',
        attributes: { tenantId: scope.tenantId },
      })
      throw err
    }
    if (!creds) {
      logger.debug('No marketplace credentials found for scope', { tenantId: scope.tenantId, organizationId: scope.organizationId })
      return { ...scopedConfig, ...operatorContextMeta }
    }
    const tenantConfig = buildTenantS3DriverConfig(creds, scope, sanitizedConfig.bucket)
    if (!tenantConfig) {
      throw new StorageDriverError('invalid_config', '[internal] Tenant S3 storage requires explicit access keys')
    }
    logger.debug('Injecting marketplace credentials into S3 driver config')
    return {
      ...tenantConfig,
      bucket: sanitizedConfig.bucket ?? tenantConfig.bucket,
      region: sanitizedConfig.region ?? tenantConfig.region,
      endpoint: sanitizedConfig.endpoint ?? tenantConfig.endpoint,
      forcePathStyle: sanitizedConfig.forcePathStyle ?? tenantConfig.forcePathStyle,
      ...(sanitizedConfig.pathPrefix !== undefined ? { pathPrefix: sanitizedConfig.pathPrefix } : {}),
    }
  }

  registerStorageProviderMetadata('s3', S3_STORAGE_PROVIDER_DESCRIPTOR)
  registerExternalCredentialEnhancer('s3', enhancer)
  registerStorageCredentialEnhancer('s3', enhancer)
>>>>>>> c97ee4f9e0 (fix(storage_s3): restrict operator AWS identity and bucket overrides on partitions (#14414))
}

function registerServices(container: AppContainer) {
  container.register({
    s3HealthCheck: asValue(s3HealthCheck),
    storageS3QuotaRecoveryScheduler: asValue(scheduleStorageS3QuotaRecovery),
    storageService: asFunction(
      ({ integrationCredentialsService, attachmentQuotaService, storageS3QuotaRecoveryScheduler }: {
        integrationCredentialsService: IntegrationCredentialsService
        attachmentQuotaService: AttachmentQuotaService
        storageS3QuotaRecoveryScheduler: (
          payload: { reservationId: string; tenantId: string; organizationId: string },
          delayMs: number,
        ) => Promise<void>
      }) => {
        // StorageService factory — builds the service lazily using credentials
        // resolved from the Integration Marketplace per request.
        return {
          async _resolveService(scope: { tenantId: string; organizationId: string }) {
            const creds = await integrationCredentialsService.resolve('storage_s3', scope)
            if (!creds) throw new Error('[internal] S3 storage integration is not configured for this tenant.')
            return createStorageService({
              authMode: creds.authMode === 'ambient' || creds.authMode === 'access_keys'
                ? (creds.authMode as 'ambient' | 'access_keys')
                : undefined,
              bucket: String(creds.bucket ?? ''),
              region: creds.region ? String(creds.region) : undefined,
              endpoint: creds.endpoint ? String(creds.endpoint) : undefined,
              forcePathStyle: Boolean(creds.forcePathStyle),
              accessKeyId: creds.accessKeyId ? String(creds.accessKeyId) : undefined,
              secretAccessKey: creds.secretAccessKey ? String(creds.secretAccessKey) : undefined,
              sessionToken: creds.sessionToken ? String(creds.sessionToken) : undefined,
              quotaService: attachmentQuotaService,
              quotaRecoveryScheduler: storageS3QuotaRecoveryScheduler,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              // Credentials are resolved from the Integration Marketplace (encrypted at rest)
              // and injected directly rather than via env prefix for the standalone service.
            } as Parameters<typeof createStorageService>[0])
          },
        }
      },
    )
      .scoped()
      .proxy(),
  })
}


function registerLegacy(container: AppContainer) {
  registerCredentialEnhancer((scope) =>
    container.resolve<IntegrationCredentialsService>('integrationCredentialsService').resolve('storage_s3', scope))
  registerServices(container)
}

async function resolveCurrentCredentials(scope: { tenantId: string; organizationId: string }) {
  const active = getRequestScopeContainer()
  if (active) return active.resolve<IntegrationCredentialsService>('integrationCredentialsService').resolve('storage_s3', scope)
  return runInRequestScope(async () => {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const caller = await createRequestContainer()
    try {
      return await caller.resolve<IntegrationCredentialsService>('integrationCredentialsService').resolve('storage_s3', scope)
    } finally {
      await caller.dispose()
    }
  })
}

export const register = defineProcessDiRegistrar((container: AppContainer) => {
  registerServices(container)
  registerProcessActivation(container, () => registerCredentialEnhancer(resolveCurrentCredentials))
}, { legacy: registerLegacy })
