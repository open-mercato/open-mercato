import type { Readable } from 'node:stream'
import { z } from 'zod'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import {
  STORAGE_DRIVER_CONTRACT_VERSION,
  StorageDriverError,
  defineStorageDriver,
  findForbiddenStorageConfigSecretKeys,
  isStorageDriverError,
  type StorageCapabilities,
  type StorageConfigFieldDescriptor,
  type StorageDriverDefinition,
  type StorageDriverErrorCode,
  type StorageDriverHost,
  type StorageDriverInstance,
  type StorageDriverLogger,
  type StorageDriverScope,
  type StorageEnvHint,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  DEFAULT_SIGV4_MULTIPART_PART_SIZE_BYTES,
  DEFAULT_SIGV4_TIMEOUT_MS,
  SigV4StorageClient,
  assertCredentialsEnvPrefixAllowed,
  assertEnterpriseStorageEnabled,
  assertStaticallySafeStorageEndpoint,
  assertStorageKeyScoped,
  assertStorageListPrefixScoped,
  buildStorageObjectKey,
  filterScopedObjects,
  isAllowInternalStorageEndpointsEnabled,
  normalizeObjectPathPrefix,
  parseAllowedCredentialPrefixes,
  toLocalPathFromStream,
  trimSlashes,
  type HostLookup,
  type StorageObjectScope,
} from '@open-mercato/enterprise-storage-kit'

export const CLOUDFLARE_R2_PACKAGE_NAME = '@open-mercato/enterprise-storage-cloudflare-r2' as const
export const CLOUDFLARE_R2_PROVIDER_ID = 'open-mercato/cloudflare-r2' as const
export const CLOUDFLARE_R2_DRIVER_KEY = 'cloudflare-r2' as const
export const CLOUDFLARE_R2_REGION = 'auto' as const
export const CLOUDFLARE_R2_JURISDICTIONS = ['default', 'eu', 'fedramp'] as const
export const CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV =
  'OM_STORAGE_R2_ALLOWED_CREDENTIAL_PREFIXES' as const
export const CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV_ALIAS =
  'OM_STORAGE_CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES' as const
export const CLOUDFLARE_R2_ALLOWED_BUCKETS_ENV =
  'OM_STORAGE_R2_ALLOWED_BUCKETS' as const
export const CLOUDFLARE_R2_ALLOWED_BUCKETS_ENV_ALIAS =
  'OM_STORAGE_CLOUDFLARE_R2_ALLOWED_BUCKETS' as const

export type CloudflareR2Jurisdiction = (typeof CLOUDFLARE_R2_JURISDICTIONS)[number]

const ACCOUNT_ID_PATTERN = /^[0-9a-fA-F]{32}$/
const BUCKET_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/
const ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
const DISALLOWED_CONFIG_ENDPOINT_KEYS = new Set(['endpoint', 'publicbaseurl'])

export const CLOUDFLARE_R2_CAPABILITIES: StorageCapabilities = Object.freeze({
  streamingUpload: true,
  streamingDownload: true,
  conditionalCreateOnly: true,
  signedUrls: true,
  listObjects: true,
  pendingUploadCleanup: true,
})

export const CLOUDFLARE_R2_CONFIG_FIELDS: readonly StorageConfigFieldDescriptor[] = Object.freeze([
  Object.freeze({
    key: 'bucket',
    type: 'text',
    superAdminOrAllowlistedOnly: true,
    labelKey: 'attachments.partitions.form.bucketLabel',
    defaultLabel: 'Bucket',
    placeholderKey: 'attachments.partitions.form.bucketPlaceholder',
    defaultPlaceholder: 'Leave empty to use OM_STORAGE_R2_BUCKET',
  }),
  Object.freeze({
    key: 'jurisdiction',
    type: 'select',
    labelKey: 'attachments.partitions.form.jurisdictionLabel',
    defaultLabel: 'Jurisdiction',
    options: Object.freeze([
      Object.freeze({
        value: 'default',
        labelKey: 'attachments.partitions.form.jurisdictionDefault',
        defaultLabel: 'Default (Global)',
      }),
      Object.freeze({
        value: 'eu',
        labelKey: 'attachments.partitions.form.jurisdictionEu',
        defaultLabel: 'European Union (EU)',
      }),
      Object.freeze({
        value: 'fedramp',
        labelKey: 'attachments.partitions.form.jurisdictionFedramp',
        defaultLabel: 'FedRAMP',
      }),
    ]),
  }),
  Object.freeze({
    key: 'pathPrefix',
    type: 'text',
    labelKey: 'attachments.partitions.form.pathPrefixLabel',
    defaultLabel: 'Path prefix',
    placeholderKey: 'attachments.partitions.form.pathPrefixPlaceholder',
    defaultPlaceholder: 'Optional key prefix inside bucket',
  }),
  Object.freeze({
    key: 'credentialsEnvPrefix',
    type: 'text',
    superAdminOrAllowlistedOnly: true,
    labelKey: 'attachments.partitions.form.credentialsEnvPrefixLabel',
    defaultLabel: 'Credentials env prefix',
    helpKey: 'attachments.partitions.form.credentialsEnvPrefixHelp',
    defaultHelp:
      'Reads {PREFIX}_ACCESS_KEY_ID and {PREFIX}_SECRET_ACCESS_KEY from environment variables (superadmin or allowlisted prefixes only).',
    credentialModes: Object.freeze(['env'] as const),
  }),
])

export const CLOUDFLARE_R2_REQUIRED_ENV: readonly StorageEnvHint[] = Object.freeze([
  Object.freeze({
    envVar: 'OM_STORAGE_R2_ACCOUNT_ID',
    hintKey: 'attachments.storageProviders.cloudflareR2.env.accountId',
    defaultHint: 'Cloudflare 32-hex account ID for the R2 S3-API endpoint',
  }),
  Object.freeze({
    envVar: 'OM_STORAGE_R2_ACCESS_KEY_ID',
    hintKey: 'attachments.storageProviders.cloudflareR2.env.accessKeyId',
    defaultHint: 'Cloudflare R2 S3-API access key ID',
  }),
  Object.freeze({
    envVar: 'OM_STORAGE_R2_SECRET_ACCESS_KEY',
    hintKey: 'attachments.storageProviders.cloudflareR2.env.secretAccessKey',
    defaultHint: 'Cloudflare R2 S3-API secret access key',
  }),
])

function optionalTrimmedString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function optionalLowercaseString(value: unknown): unknown {
  const normalized = optionalTrimmedString(value)
  return typeof normalized === 'string' ? normalized.toLowerCase() : normalized
}

function validateSafePathPrefix(value: string): boolean {
  try {
    normalizeObjectPathPrefix(value)
    return true
  } catch {
    return false
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return value.slice(0, end)
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

const bucketSchema = z
  .string()
  .trim()
  .min(1, 'Bucket name cannot be empty')
  .max(63, 'Bucket name must be at most 63 characters')
  .regex(BUCKET_PATTERN, 'Bucket name must use lowercase letters, digits, dots, hyphens, or underscores')
  .refine((val) => !val.includes('..'), 'Bucket name cannot contain consecutive dots')

const accountIdSchema = z
  .string()
  .trim()
  .regex(ACCOUNT_ID_PATTERN, 'OM_STORAGE_R2_ACCOUNT_ID must be a 32-character hexadecimal Cloudflare account ID')

const jurisdictionSchema = z.enum(CLOUDFLARE_R2_JURISDICTIONS)

const pathPrefixSchema = z
  .string()
  .trim()
  .max(256, 'pathPrefix must be at most 256 characters')
  .refine(validateSafePathPrefix, 'pathPrefix contains unsafe or traversal path segments')

const credentialsEnvPrefixSchema = z
  .string()
  .trim()
  .regex(
    ENV_PREFIX_PATTERN,
    'credentialsEnvPrefix must start with an uppercase letter and contain only A-Z, 0-9, and _',
  )

function parseAllowedCloudflareR2Buckets(raw: string | undefined): string[] {
  const buckets: string[] = []
  const seen = new Set<string>()
  for (const trimmed of parseCommaSeparatedList(raw)) {
    const parsed = bucketSchema.safeParse(trimmed)
    if (!parsed.success) {
      throw new StorageDriverError(
        'invalid_settings',
        `Invalid bucket "${trimmed}" in ${CLOUDFLARE_R2_ALLOWED_BUCKETS_ENV}.`,
      )
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data)
      buckets.push(parsed.data)
    }
  }
  return buckets
}

function readCloudflareR2AllowedBucketsFromEnv(
  env: Record<string, string | undefined>,
): string[] {
  const merged = new Set<string>()
  for (const envName of [
    CLOUDFLARE_R2_ALLOWED_BUCKETS_ENV,
    CLOUDFLARE_R2_ALLOWED_BUCKETS_ENV_ALIAS,
  ]) {
    for (const bucket of parseAllowedCloudflareR2Buckets(env[envName])) {
      merged.add(bucket)
    }
  }
  return [...merged]
}

export const cloudflareR2SettingsSchema = z
  .object({
    accountId: z.preprocess(optionalTrimmedString, accountIdSchema.optional()),
    bucket: z.preprocess(optionalTrimmedString, bucketSchema.optional()),
    accessKeyId: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
    secretAccessKey: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
    sessionToken: z.preprocess(optionalTrimmedString, z.string().min(1).optional()),
    jurisdiction: z.preprocess(optionalLowercaseString, jurisdictionSchema.optional()),
    pathPrefix: z.preprocess(optionalTrimmedString, pathPrefixSchema.optional()),
    endpoint: z.preprocess(
      optionalTrimmedString,
      z
        .string()
        .refine(isValidHttpUrl, 'OM_STORAGE_R2_ENDPOINT must be a valid HTTP(S) URL')
        .optional(),
    ),
    allowedBuckets: z
      .union([
        z.array(bucketSchema),
        z.string().transform((raw, ctx) => {
          try {
            return parseAllowedCloudflareR2Buckets(raw)
          } catch (error) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: error instanceof Error ? error.message : 'Invalid allowedBuckets',
            })
            return z.NEVER
          }
        }),
      ])
      .optional(),
    allowedCredentialPrefixes: z
      .union([
        z.array(credentialsEnvPrefixSchema),
        z.string().transform((raw, ctx) => {
          try {
            return parseAllowedCredentialPrefixes(raw)
          } catch (error) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: error instanceof Error ? error.message : 'Invalid allowedCredentialPrefixes',
            })
            return z.NEVER
          }
        }),
      ])
      .optional(),
    timeoutMs: z.preprocess(
      optionalTrimmedString,
      z.coerce.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
    ),
    partSizeBytes: z.preprocess(
      optionalTrimmedString,
      z.coerce.number().int().positive().optional(),
    ),
    allowInternalEndpoints: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.accountId && !data.endpoint) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accountId'],
        message: 'OM_STORAGE_R2_ACCOUNT_ID is required unless OM_STORAGE_R2_ENDPOINT is configured.',
      })
    }
    const hasAccessKey = Boolean(data.accessKeyId)
    const hasSecretKey = Boolean(data.secretAccessKey)
    if (hasAccessKey !== hasSecretKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasAccessKey ? 'secretAccessKey' : 'accessKeyId'],
        message:
          'OM_STORAGE_R2_ACCESS_KEY_ID and OM_STORAGE_R2_SECRET_ACCESS_KEY must both be provided together.',
      })
    }
  })

export type CloudflareR2Settings = z.infer<typeof cloudflareR2SettingsSchema>

function findDisallowedConfigEndpointKeys(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const hits: string[] = []
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined) continue
    const normalized = key.trim().toLowerCase().replace(/[_-]/g, '')
    if (DISALLOWED_CONFIG_ENDPOINT_KEYS.has(normalized)) {
      hits.push(key)
    }
  }
  return hits
}

const cloudflareR2ConfigObjectSchema = z
  .object({
    bucket: z.preprocess(optionalTrimmedString, bucketSchema.optional()),
    jurisdiction: z.preprocess(optionalLowercaseString, jurisdictionSchema.optional()),
    pathPrefix: z.preprocess(optionalTrimmedString, pathPrefixSchema.optional()),
    credentialsEnvPrefix: z.preprocess(optionalTrimmedString, credentialsEnvPrefixSchema.optional()),
  })
  .strict()

export const cloudflareR2ConfigSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (raw === undefined || raw === null) return
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cloudflare R2 configuration must be an object.',
      })
      return
    }
    const secretKeys = findForbiddenStorageConfigSecretKeys(raw)
    if (secretKeys.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Secret keys are not allowed in Cloudflare R2 configuration: ${secretKeys.join(', ')}.`,
      })
    }
    const disallowedEndpointKeys = findDisallowedConfigEndpointKeys(raw)
    for (const key of disallowedEndpointKeys) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `Field "${key}" cannot be configured per partition or caller; configure deployment environment variables instead.`,
      })
    }
  })
  .transform((raw) => (raw === undefined || raw === null ? {} : raw))
  .pipe(cloudflareR2ConfigObjectSchema)

export type CloudflareR2Config = z.infer<typeof cloudflareR2ConfigSchema>

function readCloudflareR2AllowedCredentialPrefixesFromEnv(
  env: Record<string, string | undefined>,
): string[] {
  const merged = new Set<string>()
  for (const envName of [
    CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV,
    CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV_ALIAS,
  ]) {
    for (const prefix of parseAllowedCredentialPrefixes(env[envName])) {
      merged.add(prefix)
    }
  }
  return [...merged]
}

export function readCloudflareR2SettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const allowInternal = isAllowInternalStorageEndpointsEnabled(env)
  const rawAllowedParts = [
    env[CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV]?.trim(),
    env[CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV_ALIAS]?.trim(),
  ].filter((part): part is string => Boolean(part))
  const rawAllowedPrefixes = rawAllowedParts.length > 0 ? rawAllowedParts.join(',') : undefined
  const rawAllowedBucketParts = [
    env[CLOUDFLARE_R2_ALLOWED_BUCKETS_ENV]?.trim(),
    env[CLOUDFLARE_R2_ALLOWED_BUCKETS_ENV_ALIAS]?.trim(),
  ].filter((part): part is string => Boolean(part))
  const rawAllowedBuckets = rawAllowedBucketParts.length > 0 ? rawAllowedBucketParts.join(',') : undefined
  return {
    accountId: env.OM_STORAGE_R2_ACCOUNT_ID?.trim() || undefined,
    bucket: env.OM_STORAGE_R2_BUCKET?.trim() || env.OM_STORAGE_CLOUDFLARE_R2_BUCKET?.trim() || undefined,
    accessKeyId: env.OM_STORAGE_R2_ACCESS_KEY_ID?.trim() || undefined,
    secretAccessKey: env.OM_STORAGE_R2_SECRET_ACCESS_KEY?.trim() || undefined,
    sessionToken: env.OM_STORAGE_R2_SESSION_TOKEN?.trim() || undefined,
    jurisdiction: env.OM_STORAGE_R2_JURISDICTION?.trim().toLowerCase() || undefined,
    pathPrefix: env.OM_STORAGE_R2_PATH_PREFIX?.trim() || undefined,
    endpoint: env.OM_STORAGE_R2_ENDPOINT?.trim() || undefined,
    allowedBuckets: rawAllowedBuckets || undefined,
    allowedCredentialPrefixes: rawAllowedPrefixes || undefined,
    timeoutMs: env.OM_STORAGE_R2_TIMEOUT_MS?.trim() || undefined,
    allowInternalEndpoints: allowInternal,
  }
}

export function resolveCloudflareR2Endpoint(input: {
  readonly accountId?: string | null
  readonly jurisdiction?: CloudflareR2Jurisdiction | null
  readonly endpoint?: string | null
}): string {
  const customEndpoint = input.endpoint?.trim()
  if (customEndpoint) {
    return trimTrailingSlashes(customEndpoint)
  }
  const accountId = input.accountId?.trim().toLowerCase() ?? ''
  if (!accountId || !ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new StorageDriverError(
      'invalid_settings',
      'Cloudflare R2 requires a valid 32-hex OM_STORAGE_R2_ACCOUNT_ID unless OM_STORAGE_R2_ENDPOINT is set.',
      { missing: ['OM_STORAGE_R2_ACCOUNT_ID'] },
    )
  }
  const jurisdiction = input.jurisdiction ?? 'default'
  if (jurisdiction === 'eu') {
    return `https://${accountId}.eu.r2.cloudflarestorage.com`
  }
  if (jurisdiction === 'fedramp') {
    return `https://${accountId}.fedramp.r2.cloudflarestorage.com`
  }
  return `https://${accountId}.r2.cloudflarestorage.com`
}

function normalizeEndpointForBinding(endpoint: string): string {
  const trimmed = endpoint.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const normalizedPath = trimTrailingSlashes(parsed.pathname)
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}`
  } catch {
    return trimTrailingSlashes(trimmed)
  }
}

function normalizeJurisdictionValue(
  raw: unknown,
  fallback: CloudflareR2Jurisdiction = 'default',
): CloudflareR2Jurisdiction {
  if (typeof raw !== 'string') return fallback
  const lower = raw.trim().toLowerCase()
  if (lower === 'eu' || lower === 'fedramp' || lower === 'default') return lower
  return fallback
}

export function normalizeCloudflareR2Binding(input: {
  readonly settings: CloudflareR2Settings
  readonly config: Readonly<Record<string, unknown>>
}): Record<string, unknown> {
  const accountId = (input.settings.accountId ?? '').trim().toLowerCase()
  const rawBucket = typeof input.config.bucket === 'string' && input.config.bucket.trim()
    ? input.config.bucket.trim()
    : (input.settings.bucket?.trim() ?? '')
  const jurisdiction = normalizeJurisdictionValue(
    input.config.jurisdiction,
    input.settings.jurisdiction ?? 'default',
  )
  const rawPathPrefix =
    typeof input.config.pathPrefix === 'string' && input.config.pathPrefix.trim()
      ? input.config.pathPrefix
      : (input.settings.pathPrefix ?? '')
  let normalizedPrefix = ''
  try {
    normalizedPrefix = trimTrailingSlashes(normalizeObjectPathPrefix(rawPathPrefix))
  } catch {
    normalizedPrefix = trimSlashes(rawPathPrefix.trim())
  }
  const credentialsEnvPrefix =
    typeof input.config.credentialsEnvPrefix === 'string'
      ? input.config.credentialsEnvPrefix.trim()
      : ''

  let endpoint = ''
  if (input.settings.endpoint) {
    endpoint = normalizeEndpointForBinding(input.settings.endpoint)
  } else if (accountId && ACCOUNT_ID_PATTERN.test(accountId)) {
    endpoint = normalizeEndpointForBinding(
      resolveCloudflareR2Endpoint({ accountId, jurisdiction }),
    )
  }

  return {
    accountId,
    bucket: rawBucket,
    jurisdiction,
    endpoint,
    pathPrefix: normalizedPrefix,
    credentialsEnvPrefix,
  }
}

export interface ResolveCloudflareR2CredentialsOptions {
  readonly settings: CloudflareR2Settings
  readonly credentialsEnvPrefix?: string
  readonly env?: Record<string, string | undefined>
  /**
   * Only when explicitly `true` may an unallowlisted `credentialsEnvPrefix` be used;
   * otherwise (`false` or `undefined`), fails closed unless the prefix is allowlisted.
   */
  readonly isSuperAdmin?: boolean
  readonly allowedCredentialPrefixes?: readonly string[]
}

export function resolveCloudflareR2Credentials(
  options: ResolveCloudflareR2CredentialsOptions,
): {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
} {
  const env = options.env ?? process.env
  const prefix = options.credentialsEnvPrefix?.trim()

  if (prefix) {
    if (!ENV_PREFIX_PATTERN.test(prefix)) {
      throw new StorageDriverError(
        'invalid_config',
        'Invalid credentialsEnvPrefix format. Expected uppercase letters, digits, and underscores.',
      )
    }

    if (options.isSuperAdmin !== true) {
      const mergedAllowlist = [
        ...(options.allowedCredentialPrefixes ?? []),
        ...(options.settings.allowedCredentialPrefixes ?? []),
        ...readCloudflareR2AllowedCredentialPrefixesFromEnv(env),
      ]
      assertCredentialsEnvPrefixAllowed(prefix, {
        allowedPrefixes: mergedAllowlist,
        isSuperAdmin: false,
        providerName: CLOUDFLARE_R2_DRIVER_KEY,
      })
    }

    const accessKeyEnv = `${prefix}_ACCESS_KEY_ID`
    const secretKeyEnv = `${prefix}_SECRET_ACCESS_KEY`
    const sessionTokenEnv = `${prefix}_SESSION_TOKEN`
    const accessKeyId = env[accessKeyEnv]?.trim()
    const secretAccessKey = env[secretKeyEnv]?.trim()
    const sessionToken = env[sessionTokenEnv]?.trim()

    const missing: string[] = []
    if (!accessKeyId) missing.push(accessKeyEnv)
    if (!secretAccessKey) missing.push(secretKeyEnv)
    if (missing.length > 0) {
      throw new StorageDriverError(
        'invalid_config',
        `Cloudflare R2 credentialsEnvPrefix "${prefix}" is missing required environment variables: ${missing.join(', ')}.`,
        { missing },
      )
    }

    return {
      accessKeyId: accessKeyId!,
      secretAccessKey: secretAccessKey!,
      ...(sessionToken ? { sessionToken } : {}),
    }
  }

  const accessKeyId = options.settings.accessKeyId?.trim()
  const secretAccessKey = options.settings.secretAccessKey?.trim()
  const sessionToken = options.settings.sessionToken?.trim()
  const missing: string[] = []
  if (!accessKeyId) missing.push('OM_STORAGE_R2_ACCESS_KEY_ID')
  if (!secretAccessKey) missing.push('OM_STORAGE_R2_SECRET_ACCESS_KEY')
  if (missing.length > 0) {
    throw new StorageDriverError(
      'invalid_settings',
      `Cloudflare R2 is missing required credentials: ${missing.join(', ')}.`,
      { missing },
    )
  }

  return {
    accessKeyId: accessKeyId!,
    secretAccessKey: secretAccessKey!,
    ...(sessionToken ? { sessionToken } : {}),
  }
}

export interface CloudflareR2DriverOptions {
  readonly settings: CloudflareR2Settings
  readonly config?: Readonly<Record<string, unknown>>
  readonly env?: Record<string, string | undefined>
  readonly scope?: StorageDriverScope | null
  readonly namespace?: string
  readonly logger?: StorageDriverLogger
  readonly isSuperAdmin?: boolean
  readonly lookupHost?: HostLookup
  readonly fetchImpl?: typeof fetch
}

function assertCleanRawConfig(rawConfig: Readonly<Record<string, unknown>> | undefined): void {
  if (!rawConfig) return
  const secretKeys = findForbiddenStorageConfigSecretKeys(rawConfig)
  if (secretKeys.length > 0) {
    throw new StorageDriverError(
      'invalid_config',
      `Secret keys are not allowed in Cloudflare R2 configuration: ${secretKeys.join(', ')}.`,
    )
  }
  const disallowedEndpoints = findDisallowedConfigEndpointKeys(rawConfig)
  if (disallowedEndpoints.length > 0) {
    throw new StorageDriverError(
      'invalid_config',
      `Fields "${disallowedEndpoints.join(', ')}" cannot be configured per partition or caller.`,
    )
  }
}

export class CloudflareR2StorageDriver implements StorageDriverInstance {
  readonly key = CLOUDFLARE_R2_DRIVER_KEY
  readonly providerId = CLOUDFLARE_R2_PROVIDER_ID
  readonly capabilities: StorageCapabilities = CLOUDFLARE_R2_CAPABILITIES

  private readonly client: SigV4StorageClient
  private readonly bucket: string
  private readonly endpoint: string
  private readonly jurisdiction: CloudflareR2Jurisdiction
  private readonly pathPrefix: string
  private readonly scope: StorageDriverScope | null
  private readonly defaultNamespace?: string
  private readonly timeoutMs: number
  private readonly logger?: StorageDriverLogger

  constructor(options: CloudflareR2DriverOptions) {
    const env = options.env ?? process.env
    assertEnterpriseStorageEnabled(env, CLOUDFLARE_R2_PACKAGE_NAME)

    assertCleanRawConfig(options.config)

    const parsedSettings = cloudflareR2SettingsSchema.safeParse(options.settings)
    if (!parsedSettings.success) {
      const detail = parsedSettings.error.issues
        .map((issue) => `${issue.path.map(String).join('.') || 'settings'}: ${issue.message}`)
        .join('; ')
      throw new StorageDriverError(
        'invalid_settings',
        `Invalid Cloudflare R2 settings: ${detail}`,
      )
    }

    const parsedConfig = cloudflareR2ConfigSchema.safeParse(options.config ?? {})
    if (!parsedConfig.success) {
      const detail = parsedConfig.error.issues
        .map((issue) => `${issue.path.map(String).join('.') || 'config'}: ${issue.message}`)
        .join('; ')
      throw new StorageDriverError(
        'invalid_config',
        `Invalid Cloudflare R2 configuration: ${detail}`,
      )
    }

    const settings = parsedSettings.data
    const config = parsedConfig.data

    const bucket = config.bucket ?? settings.bucket
    if (!bucket) {
      throw new StorageDriverError(
        'invalid_config',
        'Cloudflare R2 requires a bucket in partition/caller config or OM_STORAGE_R2_BUCKET.',
        { missing: ['OM_STORAGE_R2_BUCKET'] },
      )
    }

    if (config.bucket && config.bucket !== settings.bucket && options.isSuperAdmin !== true) {
      const envDefaultBucket =
        env.OM_STORAGE_R2_BUCKET?.trim() || env.OM_STORAGE_CLOUDFLARE_R2_BUCKET?.trim()
      const mergedAllowedBuckets = new Set<string>([
        ...(settings.allowedBuckets ?? []),
        ...readCloudflareR2AllowedBucketsFromEnv(env),
        ...(envDefaultBucket ? [envDefaultBucket] : []),
      ])
      if (!mergedAllowedBuckets.has(config.bucket)) {
        throw new StorageDriverError(
          'permission_denied',
          `Cloudflare R2 bucket override "${config.bucket}" requires superadmin privileges or an allowlisted bucket in ${CLOUDFLARE_R2_ALLOWED_BUCKETS_ENV}.`,
        )
      }
    }

    const jurisdiction: CloudflareR2Jurisdiction =
      config.jurisdiction ?? settings.jurisdiction ?? 'default'

    const endpoint = resolveCloudflareR2Endpoint({
      accountId: settings.accountId,
      jurisdiction,
      endpoint: settings.endpoint,
    })

    const allowInternal =
      settings.allowInternalEndpoints ?? isAllowInternalStorageEndpointsEnabled(env)

    assertStaticallySafeStorageEndpoint(endpoint, {
      allowInternal,
      env,
    })

    const credentials = resolveCloudflareR2Credentials({
      settings,
      credentialsEnvPrefix: config.credentialsEnvPrefix,
      env,
      isSuperAdmin: options.isSuperAdmin,
    })

    const pathPrefix = normalizeObjectPathPrefix(config.pathPrefix ?? settings.pathPrefix)

    let validatedScope: StorageDriverScope | null = null
    if (options.scope) {
      const orgId = options.scope.organizationId?.trim()
      const tenantId = options.scope.tenantId?.trim()
      if (!orgId || !tenantId) {
        throw new StorageDriverError(
          'scope_violation',
          'Cloudflare R2 driver requires both organizationId and tenantId when scoped.',
        )
      }
      validatedScope = { organizationId: orgId, tenantId }
    }

    this.bucket = bucket
    this.endpoint = endpoint
    this.jurisdiction = jurisdiction
    this.pathPrefix = pathPrefix
    this.scope = validatedScope
    this.defaultNamespace = options.namespace?.trim() || undefined
    this.timeoutMs = settings.timeoutMs ?? DEFAULT_SIGV4_TIMEOUT_MS
    this.logger = options.logger

    this.client = new SigV4StorageClient({
      bucket,
      region: CLOUDFLARE_R2_REGION,
      endpoint,
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken,
      forcePathStyle: true,
      timeoutMs: this.timeoutMs,
      partSizeBytes: settings.partSizeBytes ?? DEFAULT_SIGV4_MULTIPART_PART_SIZE_BYTES,
      allowInternalEndpoints: allowInternal,
      env,
      lookupHost: options.lookupHost,
      fetchImpl: options.fetchImpl,
    })
  }

  getBucket(): string {
    return this.bucket
  }

  getEndpoint(): string {
    return this.endpoint
  }

  getJurisdiction(): CloudflareR2Jurisdiction {
    return this.jurisdiction
  }

  private resolveWriteScope(
    orgId: string | null | undefined,
    tenantId: string | null | undefined,
  ): {
    readonly effectiveScope: StorageObjectScope | null
    readonly effectiveOrgId: string | null | undefined
    readonly effectiveTenantId: string | null | undefined
  } {
    const cleanOrg = typeof orgId === 'string' && orgId.trim() ? orgId.trim() : null
    const cleanTenant = typeof tenantId === 'string' && tenantId.trim() ? tenantId.trim() : null

    if (this.scope) {
      if (cleanOrg && cleanOrg !== this.scope.organizationId) {
        throw new StorageDriverError(
          'scope_violation',
          'Storage write organizationId does not match active driver scope.',
        )
      }
      if (cleanTenant && cleanTenant !== this.scope.tenantId) {
        throw new StorageDriverError(
          'scope_violation',
          'Storage write tenantId does not match active driver scope.',
        )
      }
      return {
        effectiveScope: this.scope,
        effectiveOrgId: this.scope.organizationId,
        effectiveTenantId: this.scope.tenantId,
      }
    }

    if (cleanOrg || cleanTenant) {
      return {
        effectiveScope: { organizationId: cleanOrg, tenantId: cleanTenant },
        effectiveOrgId: cleanOrg,
        effectiveTenantId: cleanTenant,
      }
    }

    return {
      effectiveScope: null,
      effectiveOrgId: null,
      effectiveTenantId: null,
    }
  }

  private resolveEffectiveNamespace(partitionCode?: string | null): string | undefined {
    const provided = typeof partitionCode === 'string' ? partitionCode.trim() : ''
    if (this.defaultNamespace) {
      if (provided && provided !== this.defaultNamespace) {
        throw new StorageDriverError(
          'scope_violation',
          `Storage operation partitionCode "${provided}" does not match active driver namespace "${this.defaultNamespace}".`,
        )
      }
      return this.defaultNamespace
    }
    return provided || undefined
  }

  prepareStoragePath(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
  }): string {
    const effectiveNamespace = this.resolveEffectiveNamespace(payload.partitionCode)
    const { effectiveOrgId, effectiveTenantId } = this.resolveWriteScope(
      payload.orgId,
      payload.tenantId,
    )
    return buildStorageObjectKey({
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace ?? payload.partitionCode,
      orgId: effectiveOrgId,
      tenantId: effectiveTenantId,
      fileName: payload.fileName,
    })
  }

  async store(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    buffer: Buffer
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }> {
    const effectiveNamespace = this.resolveEffectiveNamespace(payload.partitionCode)
    const { effectiveScope } = this.resolveWriteScope(payload.orgId, payload.tenantId)
    const key = payload.storagePath
      ? assertStorageKeyScoped(payload.storagePath, effectiveScope, {
          pathPrefix: this.pathPrefix,
          partitionCode: effectiveNamespace,
        })
      : this.prepareStoragePath({
          ...payload,
          partitionCode: effectiveNamespace ?? payload.partitionCode,
        })

    const result = await this.client.putObject({
      key,
      body: payload.buffer,
      contentType: payload.contentType,
      createOnly: true,
    })

    return {
      storagePath: key,
      driverMeta: {
        bucket: this.bucket,
        jurisdiction: this.jurisdiction,
        ...(result.etag ? { etag: result.etag } : {}),
      },
    }
  }

  async storeStream(payload: {
    partitionCode: string
    orgId: string | null | undefined
    tenantId: string | null | undefined
    fileName: string
    stream: Readable
    storagePath?: string
    contentType?: string
  }): Promise<{ storagePath: string; driverMeta?: Record<string, unknown> | null }> {
    const effectiveNamespace = this.resolveEffectiveNamespace(payload.partitionCode)
    const { effectiveScope } = this.resolveWriteScope(payload.orgId, payload.tenantId)
    const key = payload.storagePath
      ? assertStorageKeyScoped(payload.storagePath, effectiveScope, {
          pathPrefix: this.pathPrefix,
          partitionCode: effectiveNamespace,
        })
      : this.prepareStoragePath({
          ...payload,
          partitionCode: effectiveNamespace ?? payload.partitionCode,
        })

    const result = await this.client.putStream({
      key,
      stream: payload.stream,
      contentType: payload.contentType,
      createOnly: true,
    })

    return {
      storagePath: key,
      driverMeta: {
        bucket: this.bucket,
        jurisdiction: this.jurisdiction,
        multipart: result.multipart,
        bytes: result.bytes,
        ...(result.etag ? { etag: result.etag } : {}),
      },
    }
  }

  async read(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ buffer: Buffer; contentType?: string }> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })
    const result = await this.client.getObject({ key })
    return {
      buffer: result.buffer,
      ...(result.contentType ? { contentType: result.contentType } : {}),
    }
  }

  async readStream(partitionCode: string, storagePath: string): Promise<Readable> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })
    const result = await this.client.getStream({ key })
    return result.stream
  }

  async toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    const stream = await this.readStream(partitionCode, storagePath)
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new StorageDriverError('timeout', 'Cloudflare R2 stream download timed out.'))
    }, this.timeoutMs)
    timer.unref()
    try {
      return await toLocalPathFromStream(stream, storagePath, {
        prefix: 'om-r2-',
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  async delete(partitionCode: string, storagePath: string): Promise<void> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })
    try {
      await this.client.deleteObject({ key })
    } catch (error) {
      if (
        isStorageDriverError(error) &&
        (error.code === 'scope_violation' ||
          error.code === 'path_traversal' ||
          error.code === 'unsafe_endpoint' ||
          error.code === 'edition_unavailable')
      ) {
        throw error
      }
      this.logger?.warn('Best-effort Cloudflare R2 object delete failed', {
        bucket: this.bucket,
        code: isStorageDriverError(error) ? error.code : 'delete_failed',
      })
    }
  }

  async deleteStrict(partitionCode: string, storagePath: string): Promise<void> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })
    await this.client.deleteObject({ key })
  }

  async deletePendingUpload(partitionCode: string, storagePath: string): Promise<void> {
    const effectiveNamespace = this.resolveEffectiveNamespace(partitionCode)
    const key = assertStorageKeyScoped(storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      partitionCode: effectiveNamespace,
    })
    await this.client.deletePendingUpload({ key })
  }

  async listObjects(input: {
    prefix: string
    maxKeys?: number
    continuationToken?: string
  }): Promise<{
    files: Array<{ key: string; size: number; lastModified: Date }>
    truncated: boolean
    nextContinuationToken?: string
  }> {
    const scopedPrefix = assertStorageListPrefixScoped(input.prefix, this.scope, {
      pathPrefix: this.pathPrefix,
      namespace: this.defaultNamespace,
      requireScopeSegments: true,
    })
    const result = await this.client.listObjects({
      prefix: scopedPrefix,
      maxKeys: input.maxKeys,
      continuationToken: input.continuationToken,
    })
    const files = filterScopedObjects(result.files, this.scope, {
      pathPrefix: this.pathPrefix,
      namespace: this.defaultNamespace,
    })
    return {
      files,
      truncated: result.truncated,
      ...(result.nextContinuationToken ? { nextContinuationToken: result.nextContinuationToken } : {}),
    }
  }

  async getSignedUrl(input: {
    storagePath: string
    operation: 'upload' | 'download'
    expiresInSeconds?: number
    contentType?: string
    contentLength?: number
    createOnly?: boolean
  }): Promise<string> {
    const key = assertStorageKeyScoped(input.storagePath, this.scope, {
      pathPrefix: this.pathPrefix,
      namespace: this.defaultNamespace,
    })
    return this.client.getSignedUrl({
      key,
      operation: input.operation,
      expiresInSeconds: input.expiresInSeconds,
      contentType: input.contentType,
      contentLength: input.contentLength,
      createOnly: input.createOnly,
    })
  }

  async probe(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; code?: StorageDriverErrorCode; detail?: string }> {
    return this.client.probe(signal)
  }
}

export const cloudflareR2StorageDriver: StorageDriverDefinition<
  CloudflareR2Settings,
  CloudflareR2Config
> = defineStorageDriver<CloudflareR2Settings, CloudflareR2Config>({
  contractVersion: STORAGE_DRIVER_CONTRACT_VERSION,
  id: CLOUDFLARE_R2_PROVIDER_ID,
  driverKey: CLOUDFLARE_R2_DRIVER_KEY,
  mode: 'remote',
  edition: 'enterprise',
  capabilities: CLOUDFLARE_R2_CAPABILITIES,
  configFields: CLOUDFLARE_R2_CONFIG_FIELDS,
  settingsSchema: cloudflareR2SettingsSchema,
  configSchema: cloudflareR2ConfigSchema,
  validateConfig(context) {
    if (findForbiddenStorageConfigSecretKeys(context.config).length > 0) return false
    if (findDisallowedConfigEndpointKeys(context.config).length > 0) return false

    const parsedConfig = cloudflareR2ConfigSchema.safeParse(context.config)
    if (!parsedConfig.success) return false

    const config = parsedConfig.data
    const jurisdiction = config.jurisdiction ?? context.settings.jurisdiction ?? 'default'

    let endpoint: string
    try {
      endpoint = resolveCloudflareR2Endpoint({
        accountId: context.settings.accountId,
        jurisdiction,
        endpoint: context.settings.endpoint,
      })
    } catch {
      return false
    }

    // Propagate StorageDriverError('unsafe_endpoint') directly so resolveStorageProvider
    // surfaces `unsafe_endpoint` while sync validator bridges catch it as `false`.
    assertStaticallySafeStorageEndpoint(endpoint, {
      allowInternal: context.settings.allowInternalEndpoints === true,
    })

    if (context.stage === 'resolved') {
      const effectiveBucket = config.bucket ?? context.settings.bucket
      if (!effectiveBucket) return false
      const hasDefaultCreds = Boolean(
        context.settings.accessKeyId && context.settings.secretAccessKey,
      )
      if (!config.credentialsEnvPrefix && !hasDefaultCreds) return false
    }

    return true
  },
  normalizeBinding(input) {
    return normalizeCloudflareR2Binding(input)
  },
  create({ settings, rawConfig }, host: StorageDriverHost): StorageDriverInstance {
    assertEnterpriseStorageEnabled(host.env, CLOUDFLARE_R2_PACKAGE_NAME)
    return new CloudflareR2StorageDriver({
      settings,
      config: rawConfig,
      env: host.env,
      scope: host.scope ?? null,
      namespace: host.namespace ?? host.partitionCode,
      logger: host.logger,
      isSuperAdmin: host.isSuperAdmin === true,
    })
  },
})

export default cloudflareR2StorageDriver
