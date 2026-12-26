import { z } from 'zod'
import {
  STORAGE_DRIVER_CONTRACT_VERSION,
  StorageDriverError,
  defineStorageDriver,
  type StorageConfigFieldDescriptor,
  type StorageCredentialMode,
  type StorageDriverDefinition,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  isAmbientAuthAllowed,
  isBucketAllowedForOperatorCredentials,
  isEndpointAllowedForOperatorCredentials,
  readAllowedCredentialPrefixes,
  type StorageProviderStaticDescriptor,
} from '@open-mercato/shared/lib/storage/storage-host'
import { s3StorageConfigurationSchema } from './modules/storage_s3/data/validators'
import {
  S3StorageDriver,
  S3_STORAGE_CAPABILITIES,
  S3_STORAGE_PROVIDER_ID,
} from './modules/storage_s3/lib/s3-driver'
import { validateS3StorageConfiguration } from './modules/storage_s3/lib/storage-validation'

export const S3_STORAGE_DRIVER_KEY = 's3' as const

export const S3_STORAGE_CREDENTIAL_MODES: readonly StorageCredentialMode[] = Object.freeze([
  'integration',
  'env',
  'workload_identity',
] as const)

export const S3_STORAGE_CONFIG_FIELDS: readonly StorageConfigFieldDescriptor[] = Object.freeze([
  Object.freeze({
    key: 'bucket',
    type: 'text',
    labelKey: 'attachments.partitions.form.s3BucketLabel',
    defaultLabel: 'Bucket',
    placeholderKey: 'attachments.partitions.form.s3BucketOverridePlaceholder',
    defaultPlaceholder: 'Leave empty to use integration bucket',
  }),
  Object.freeze({
    key: 'region',
    type: 'text',
    labelKey: 'attachments.partitions.form.s3RegionLabel',
    defaultLabel: 'Region',
    placeholderKey: 'attachments.partitions.form.s3RegionOverridePlaceholder',
    defaultPlaceholder: 'Leave empty to use integration region',
  }),
  Object.freeze({
    key: 'endpoint',
    type: 'url',
    labelKey: 'attachments.partitions.form.s3EndpointLabel',
    defaultLabel: 'Custom Endpoint',
    placeholderKey: 'attachments.partitions.form.s3EndpointOverridePlaceholder',
    defaultPlaceholder: 'Leave empty to use integration endpoint',
    helpKey: 'attachments.partitions.form.s3EndpointHelp',
    defaultHelp: 'Leave empty for AWS S3. Required for MinIO, DigitalOcean Spaces, etc.',
  }),
  Object.freeze({
    key: 'forcePathStyle',
    type: 'boolean',
    labelKey: 'attachments.partitions.form.s3ForcePathStyleLabel',
    defaultLabel: 'Force Path Style (required for MinIO)',
  }),
  Object.freeze({
    key: 'credentialsEnvPrefix',
    type: 'text',
    superAdminOrAllowlistedOnly: true,
    labelKey: 'attachments.partitions.form.s3CredsPrefixLabel',
    defaultLabel: 'Credentials Env Prefix',
    helpKey: 'attachments.partitions.form.s3CredsPrefixHelp',
    defaultHelp: 'Reads {PREFIX}_ACCESS_KEY_ID and {PREFIX}_SECRET_ACCESS_KEY from environment variables.',
    credentialModes: Object.freeze(['env'] as const),
  }),
])

export const S3_STORAGE_PROVIDER_DESCRIPTOR: StorageProviderStaticDescriptor = Object.freeze({
  id: S3_STORAGE_PROVIDER_ID,
  driverKey: S3_STORAGE_DRIVER_KEY,
  labelKey: 'attachments.storageProviders.s3.label',
  defaultLabel: 'Amazon S3 / S3-compatible',
  mode: 'remote',
  edition: 'oss',
  capabilities: S3_STORAGE_CAPABILITIES,
  credentialModes: S3_STORAGE_CREDENTIAL_MODES,
  configFields: S3_STORAGE_CONFIG_FIELDS,
  requiredEnv: Object.freeze([]),
})

export const s3StorageSettingsSchema = z
  .object({
    bucket: z.string().trim().min(1).optional(),
    region: z.string().trim().min(1).optional(),
    endpoint: z.string().trim().min(1).optional(),
    pathPrefix: z.string().optional(),
    forcePathStyle: z.boolean().optional(),
    authMode: z.enum(['access_keys', 'ambient']).optional(),
    credentialsEnvPrefix: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
    accessKeyId: z.string().min(1).optional(),
    secretAccessKey: z.string().min(1).optional(),
    sessionToken: z.string().min(1).optional(),
  })
  .default({})

export type S3StorageSettings = z.infer<typeof s3StorageSettingsSchema>
export type S3StorageConfig = z.infer<typeof s3StorageConfigurationSchema>

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function stripUndefinedEntries(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return result
}

const RESERVED_INTERNAL_S3_CONFIG_KEYS = new Set([
  'credentialsource',
  'env',
  'operatordefaultbucket',
  'operatordefaultendpoint',
  'allowedbuckets',
  'proto',
  'constructor',
  'prototype',
])

function mergeS3SettingsAndConfig(
  settings: S3StorageSettings,
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const rawDefined = stripUndefinedEntries(config)
  const definedConfig: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawDefined)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue
    const normalized = key.trim().toLowerCase().replace(/[_-]/g, '')
    if (RESERVED_INTERNAL_S3_CONFIG_KEYS.has(normalized)) {
      if (key === 'credentialSource' && value === 'tenant_integration') {
        Object.defineProperty(definedConfig, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      continue
    }
    Object.defineProperty(definedConfig, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  const hasConfigCredentials = Boolean(
    definedConfig.credentialSource === 'tenant_integration' ||
      definedConfig.credentialsEnvPrefix ||
      definedConfig.accessKeyId ||
      definedConfig.secretAccessKey ||
      definedConfig.sessionToken ||
      definedConfig.authMode,
  )

  return {
    ...(settings.bucket !== undefined ? { bucket: settings.bucket } : {}),
    ...(settings.region !== undefined ? { region: settings.region } : {}),
    ...(settings.endpoint !== undefined ? { endpoint: settings.endpoint } : {}),
    ...(settings.pathPrefix !== undefined ? { pathPrefix: settings.pathPrefix } : {}),
    ...(settings.forcePathStyle !== undefined ? { forcePathStyle: settings.forcePathStyle } : {}),
    ...(!hasConfigCredentials
      ? {
          ...(settings.authMode !== undefined ? { authMode: settings.authMode } : {}),
          ...(settings.credentialsEnvPrefix !== undefined
            ? { credentialsEnvPrefix: settings.credentialsEnvPrefix }
            : {}),
          ...(settings.accessKeyId !== undefined ? { accessKeyId: settings.accessKeyId } : {}),
          ...(settings.secretAccessKey !== undefined
            ? { secretAccessKey: settings.secretAccessKey }
            : {}),
          ...(settings.sessionToken !== undefined ? { sessionToken: settings.sessionToken } : {}),
        }
      : {}),
    ...definedConfig,
  }
}

function normalizeStringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function trimSlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start += 1
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return end === value.length ? value : value.slice(0, end)
}

function normalizeEndpointField(value: unknown): string {
  const trimmed = normalizeStringField(value)
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const normalizedPath = trimTrailingSlashes(parsed.pathname)
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}`
  } catch {
    return trimTrailingSlashes(trimmed)
  }
}

function normalizePathPrefixField(value: unknown): string {
  const trimmed = normalizeStringField(value)
  if (!trimmed) return ''
  return trimSlashes(trimmed)
}

export function normalizeS3Binding(input: {
  readonly settings: S3StorageSettings
  readonly config: Readonly<Record<string, unknown>>
}): Record<string, unknown> {
  const bucket = normalizeStringField(input.config.bucket ?? input.settings.bucket)
  const region = normalizeStringField(input.config.region ?? input.settings.region) || 'us-east-1'
  const endpoint = normalizeEndpointField(input.config.endpoint ?? input.settings.endpoint)
  const forcePathStyle = Boolean(input.config.forcePathStyle ?? input.settings.forcePathStyle ?? false)
  const pathPrefix = normalizePathPrefixField(input.config.pathPrefix ?? input.settings.pathPrefix)
  const credentialsEnvPrefix = normalizeStringField(
    input.config.credentialsEnvPrefix ?? input.settings.credentialsEnvPrefix,
  )

  return {
    bucket,
    region,
    endpoint,
    forcePathStyle,
    pathPrefix,
    credentialsEnvPrefix,
  }
}

function hasSettingsStaticCredentials(settings: S3StorageSettings): boolean {
  return Boolean(
    settings.accessKeyId?.trim() ||
      settings.secretAccessKey?.trim() ||
      settings.sessionToken?.trim(),
  )
}

function hasConfigExplicitCredentials(config: Readonly<Record<string, unknown>>): boolean {
  return Boolean(
    config.credentialSource === 'tenant_integration' ||
      (typeof config.accessKeyId === 'string' && config.accessKeyId.trim().length > 0) ||
      (typeof config.secretAccessKey === 'string' && config.secretAccessKey.trim().length > 0),
  )
}

export const s3StorageDriverDefinition: StorageDriverDefinition<S3StorageSettings, S3StorageConfig> =
  defineStorageDriver<S3StorageSettings, S3StorageConfig>({
    contractVersion: STORAGE_DRIVER_CONTRACT_VERSION,
    id: S3_STORAGE_PROVIDER_ID,
    driverKey: S3_STORAGE_DRIVER_KEY,
    mode: 'remote',
    edition: 'oss',
    capabilities: S3_STORAGE_CAPABILITIES,
    configFields: S3_STORAGE_CONFIG_FIELDS,
    settingsSchema: s3StorageSettingsSchema,
    configSchema: s3StorageConfigurationSchema,
    validateConfig(context) {
      const merged = mergeS3SettingsAndConfig(context.settings, context.config)
      const env = context.env ?? process.env
      const isScoped = Boolean(context.scope || merged.tenantId || merged.organizationId)
      const isOperatorAuthorized = context.isSuperAdmin === true
      if (isOperatorAuthorized && merged.credentialSource !== 'tenant_integration') {
        merged.credentialSource = 'operator'
      }
      const configPrefix =
        typeof context.config.credentialsEnvPrefix === 'string'
          ? context.config.credentialsEnvPrefix.trim()
          : ''
      const configAuthMode =
        typeof context.config.authMode === 'string' ? context.config.authMode.trim() : ''
      const configEndpoint =
        typeof context.config.endpoint === 'string' ? context.config.endpoint.trim() : ''
      const effectivePrefix =
        typeof merged.credentialsEnvPrefix === 'string' ? merged.credentialsEnvPrefix.trim() : ''
      const effectiveAuthMode =
        typeof merged.authMode === 'string' ? merged.authMode.trim() : ''
      const hasAccessKey = typeof merged.accessKeyId === 'string' && merged.accessKeyId.trim().length > 0
      const usedSettingsStaticKeys =
        !hasConfigExplicitCredentials(context.config) &&
        !configPrefix &&
        !configAuthMode &&
        hasSettingsStaticCredentials(context.settings)
      const bucket = typeof merged.bucket === 'string' ? merged.bucket.trim() : ''
      const bucketPolicy = { defaultBucket: context.settings.bucket }
      const endpointPolicy = { defaultEndpoint: context.settings.endpoint }

      // At `configured` stage, inspect only caller/partition-supplied fields so
      // deployment-level settings.authMode does not pre-empt tenant Marketplace
      // credential enhancement. At `resolved` stage, inspect the final merged config.
      const prefixToCheck = context.stage === 'configured' ? configPrefix : effectivePrefix
      const authModeToCheck = context.stage === 'configured' ? configAuthMode : effectiveAuthMode

      if (isScoped && !isOperatorAuthorized) {
        if (prefixToCheck) {
          if (!readAllowedCredentialPrefixes('s3', env).includes(prefixToCheck)) {
            throw new StorageDriverError(
              'permission_denied',
              'S3 credentialsEnvPrefix requires superadmin privileges or an operator-declared allowlist.',
            )
          }
          if (bucket && !isBucketAllowedForOperatorCredentials('s3', bucket, env, bucketPolicy)) {
            throw new StorageDriverError(
              'permission_denied',
              'S3 bucket override is not allowed with operator credentials.',
            )
          }
          if (configEndpoint && !isEndpointAllowedForOperatorCredentials('s3', configEndpoint, env, endpointPolicy)) {
            throw new StorageDriverError(
              'permission_denied',
              'S3 endpoint override is not allowed with operator credentials.',
            )
          }
        }
        if (authModeToCheck === 'ambient') {
          if (!isAmbientAuthAllowed('s3', env)) {
            throw new StorageDriverError(
              'permission_denied',
              'Ambient AWS credentials are not allowed for scoped S3 storage.',
            )
          }
          if (bucket && !isBucketAllowedForOperatorCredentials('s3', bucket, env, bucketPolicy)) {
            throw new StorageDriverError(
              'permission_denied',
              'S3 bucket override is not allowed with operator credentials.',
            )
          }
          if (configEndpoint && !isEndpointAllowedForOperatorCredentials('s3', configEndpoint, env, endpointPolicy)) {
            throw new StorageDriverError(
              'permission_denied',
              'S3 endpoint override is not allowed with operator credentials.',
            )
          }
        }
        if (context.stage === 'resolved' && usedSettingsStaticKeys) {
          if (bucket && !isBucketAllowedForOperatorCredentials('s3', bucket, env, bucketPolicy)) {
            throw new StorageDriverError(
              'permission_denied',
              'S3 bucket override is not allowed with operator credentials.',
            )
          }
          if (configEndpoint && !isEndpointAllowedForOperatorCredentials('s3', configEndpoint, env, endpointPolicy)) {
            throw new StorageDriverError(
              'permission_denied',
              'S3 endpoint override is not allowed with operator credentials.',
            )
          }
        }
        if (context.stage === 'resolved' && !hasAccessKey && !effectivePrefix) {
          if (
            !isAmbientAuthAllowed('s3', env) ||
            (bucket && !isBucketAllowedForOperatorCredentials('s3', bucket, env, bucketPolicy)) ||
            (configEndpoint && !isEndpointAllowedForOperatorCredentials('s3', configEndpoint, env, endpointPolicy))
          ) {
            throw new StorageDriverError(
              'permission_denied',
              'Scoped S3 storage requires explicit access keys and cannot use the default AWS credential chain.',
            )
          }
        }
      }

      // When at `configured` stage and operator settings carry authMode/prefix
      // while caller config did not, strip settings-only ambient/prefix before
      // calling validateS3StorageConfiguration so tenant Marketplace enhancement can run.
      const validationTarget =
        context.stage === 'configured' && isScoped && !isOperatorAuthorized
          ? {
              ...merged,
              ...(!configAuthMode ? { authMode: undefined } : {}),
              ...(!configPrefix ? { credentialsEnvPrefix: undefined } : {}),
            }
          : merged

      return validateS3StorageConfiguration({
        driverKey: S3_STORAGE_DRIVER_KEY,
        config: validationTarget,
        partitionCode: context.partitionCode ?? context.namespace,
        scope: context.scope,
        stage: context.stage,
        operatorDefaultBucket: context.settings.bucket,
        operatorDefaultEndpoint: context.settings.endpoint,
        env,
      })
    },
    normalizeBinding(input) {
      return normalizeS3Binding(input)
    },
    create({ settings, rawConfig }, host) {
      const merged = mergeS3SettingsAndConfig(settings, rawConfig)
      if (host.scope) {
        const existingTenantId = typeof merged.tenantId === 'string' ? merged.tenantId.trim() : undefined
        const existingOrgId = typeof merged.organizationId === 'string' ? merged.organizationId.trim() : undefined
        if (
          (existingTenantId && existingTenantId !== host.scope.tenantId) ||
          (existingOrgId && existingOrgId !== host.scope.organizationId)
        ) {
          throw new StorageDriverError(
            'scope_violation',
            'S3 storage configuration scope does not match the active tenant or organization scope.',
          )
        }
        merged.organizationId = host.scope.organizationId
        merged.tenantId = host.scope.tenantId
      }
      const isScoped = Boolean(host.scope || merged.organizationId || merged.tenantId)
      const usedSettingsStaticKeys =
        !hasConfigExplicitCredentials(rawConfig) &&
        !(typeof rawConfig.credentialsEnvPrefix === 'string' && rawConfig.credentialsEnvPrefix.trim().length > 0) &&
        !(typeof rawConfig.authMode === 'string' && rawConfig.authMode.trim().length > 0) &&
        hasSettingsStaticCredentials(settings)
      if (isScoped && host.isSuperAdmin !== true && usedSettingsStaticKeys) {
        const bucket = typeof merged.bucket === 'string' ? merged.bucket.trim() : ''
        const configEndpoint = typeof rawConfig.endpoint === 'string' ? rawConfig.endpoint.trim() : ''
        if (bucket && !isBucketAllowedForOperatorCredentials('s3', bucket, host.env, { defaultBucket: settings.bucket })) {
          throw new StorageDriverError(
            'permission_denied',
            'S3 bucket override is not allowed with operator credentials.',
          )
        }
        if (configEndpoint && !isEndpointAllowedForOperatorCredentials('s3', configEndpoint, host.env, { defaultEndpoint: settings.endpoint })) {
          throw new StorageDriverError(
            'permission_denied',
            'S3 endpoint override is not allowed with operator credentials.',
          )
        }
      }
      if (host.isSuperAdmin === true && merged.credentialSource !== 'tenant_integration') {
        merged.credentialSource = 'operator'
      }
      return new S3StorageDriver({
        ...merged,
        operatorDefaultBucket: settings.bucket,
        operatorDefaultEndpoint: settings.endpoint,
        allowedBuckets: undefined,
        env: host.env,
      })
    },
  })

export { S3_STORAGE_CAPABILITIES, S3_STORAGE_PROVIDER_ID }
export default s3StorageDriverDefinition
