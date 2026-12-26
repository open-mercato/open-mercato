import { z } from 'zod'
import {
  STORAGE_DRIVER_CONTRACT_VERSION,
  defineStorageDriver,
  type StorageConfigFieldDescriptor,
  type StorageCredentialMode,
  type StorageDriverDefinition,
} from '@open-mercato/shared/lib/storage/storage-driver'
import type { StorageProviderStaticDescriptor } from '@open-mercato/shared/lib/storage/storage-host'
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

function stripUndefinedEntries(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

function mergeS3SettingsAndConfig(
  settings: S3StorageSettings,
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const definedConfig = stripUndefinedEntries(config)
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
      return validateS3StorageConfiguration({
        driverKey: S3_STORAGE_DRIVER_KEY,
        config: merged,
        partitionCode: context.partitionCode ?? context.namespace,
        scope: context.scope,
        stage: context.stage,
      })
    },
    normalizeBinding(input) {
      return normalizeS3Binding(input)
    },
    create({ settings, rawConfig }, host) {
      const merged = mergeS3SettingsAndConfig(settings, rawConfig)
      if (host.scope && !merged.organizationId && !merged.tenantId) {
        merged.organizationId = host.scope.organizationId
        merged.tenantId = host.scope.tenantId
      }
      return new S3StorageDriver({
        ...merged,
        env: host.env,
      })
    },
  })

export { S3_STORAGE_CAPABILITIES, S3_STORAGE_PROVIDER_ID }
export default s3StorageDriverDefinition
